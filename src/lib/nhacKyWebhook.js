/**
 * Module xử lý Webhook Nhắc ký hồ sơ (event = nhac_ky) từ OneCDC -> ZCDC -> Zalo OA
 * Tuân thủ chặt chẽ đặc tả cập nhật:
 * - Xác thực X-Api-Key trước khi xử lý, không ghi khóa vào log.
 * - is_test=false: gửi Zalo theo recipient.sdt (chuỗi 10 số bắt đầu bằng 0).
 *   recipient.user_code chỉ dùng để đối soát, không dùng định tuyến; không suy từ noi_dung.
 * - is_test=true: user_code=null; chỉ gửi tới recipient.zalo_user_id thử nghiệm.
 * - SĐT/người nhận không hợp lệ hoặc không ánh xạ được -> trả HTTP 422, không đưa vào hàng đợi, không gửi.
 * - Chống gửi trùng nguyên tử theo tracking_id (kể cả khi đến đồng thời).
 */
import { NextResponse } from "next/server.js";
import { prisma } from "./prisma.js";
import { sendTextMessage } from "./zalo.js";
import {
  isPlainObject,
  isValidCalendarDate,
  isValidIsoWithTz,
  TRACKING_ID_REGEX,
  PHONE_10_REGEX,
  mapZaloErrorToStatus,
  validateOneCdcHeaderKey,
  findZaloIdByPhone,
} from "./ketQuaWebhook.js";

const ZALO_ID_REGEX = /^\d{6,32}$/;

function safeTracking(val) {
  return String(val || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128);
}

/**
 * Kiểm tra cấu trúc payload nhac_ky (HTTP 400 nếu sai kiểu/thiếu trường bắt buộc).
 */
export function validateNhacKyPayload(rawBody) {
  if (!isPlainObject(rawBody)) return { valid: false };

  const { event, tracking_id, sent_at, recipient, nhac_ky, is_test, noi_dung } = rawBody;

  if (event !== "nhac_ky") return { valid: false };
  if (typeof tracking_id !== "string" || !TRACKING_ID_REGEX.test(tracking_id.trim())) {
    return { valid: false };
  }
  if (!isValidIsoWithTz(sent_at)) return { valid: false };
  if (typeof is_test !== "boolean") return { valid: false };

  if (!isPlainObject(recipient)) return { valid: false };
  if (recipient.ten !== undefined && recipient.ten !== null && typeof recipient.ten !== "string") {
    return { valid: false };
  }
  if (!is_test && (typeof recipient.ten !== "string" || recipient.ten.trim().length === 0)) {
    return { valid: false };
  }
  if (recipient.user_code !== undefined && recipient.user_code !== null && typeof recipient.user_code !== "string") {
    return { valid: false };
  }
  if (recipient.sdt !== undefined && recipient.sdt !== null && typeof recipient.sdt !== "string") {
    return { valid: false };
  }
  if (recipient.zalo_user_id !== undefined && recipient.zalo_user_id !== null && typeof recipient.zalo_user_id !== "string") {
    return { valid: false };
  }

  if (!isPlainObject(nhac_ky)) return { valid: false };
  if (typeof nhac_ky.ngay_nhac !== "string" || !isValidCalendarDate(nhac_ky.ngay_nhac.trim())) {
    return { valid: false };
  }
  if (typeof nhac_ky.tong_phieu !== "number" || !Number.isInteger(nhac_ky.tong_phieu) || nhac_ky.tong_phieu < 0) {
    return { valid: false };
  }
  if (!isPlainObject(nhac_ky.chi_tiet)) return { valid: false };
  for (const val of Object.values(nhac_ky.chi_tiet)) {
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
      return { valid: false };
    }
  }

  if (typeof nhac_ky.url !== "string" || nhac_ky.url.trim().length === 0 || /\s/.test(nhac_ky.url.trim())) {
    return { valid: false };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(nhac_ky.url.trim());
  } catch {
    return { valid: false };
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return { valid: false };
  }

  if (typeof noi_dung !== "string" || noi_dung.trim().length === 0) {
    return { valid: false };
  }

  return {
    valid: true,
    data: {
      event: "nhac_ky",
      trackingId: tracking_id.trim(),
      sentAt: new Date(sent_at.trim()),
      isTest: is_test,
      recipientName: typeof recipient.ten === "string" && recipient.ten.trim() ? recipient.ten.trim() : "Thử nghiệm",
      userCode: typeof recipient.user_code === "string" && recipient.user_code.trim() ? recipient.user_code.trim() : null,
      recipientPhone: typeof recipient.sdt === "string" && recipient.sdt.trim() ? recipient.sdt.trim() : null,
      providedZaloId:
        typeof recipient.zalo_user_id === "string" && recipient.zalo_user_id.trim()
          ? recipient.zalo_user_id.trim()
          : null,
      remindDate: nhac_ky.ngay_nhac.trim(),
      totalDocs: nhac_ky.tong_phieu,
      chiTiet: nhac_ky.chi_tiet,
      detailJson: JSON.stringify(nhac_ky.chi_tiet),
      signUrl: nhac_ky.url.trim(),
      noiDung: noi_dung.trim(),
    },
  };
}

/**
 * Ánh xạ người nhận theo quy tắc OneCDC:
 * - is_test = true: chỉ gửi tới recipient.zalo_user_id thử nghiệm.
 * - is_test = false: định tuyến theo recipient.sdt (chuỗi 10 số bắt đầu bằng 0); user_code chỉ lưu đối soát.
 */
export async function resolveNhacKyRecipient({ isTest, recipientPhone, providedZaloId }) {
  if (isTest) {
    if (!providedZaloId || !ZALO_ID_REGEX.test(providedZaloId)) {
      return { ok: false, reason: "invalid_test_zalo_user_id" };
    }
    return {
      ok: true,
      targetZaloUserId: providedZaloId,
      mappedBy: "is_test_zalo_user_id",
    };
  }

  if (!recipientPhone || !PHONE_10_REGEX.test(recipientPhone)) {
    return { ok: false, reason: "invalid_recipient_phone" };
  }

  const zaloUserId = await findZaloIdByPhone(recipientPhone, { preferStaff: true });
  if (!zaloUserId) {
    return { ok: false, reason: "phone_not_linked_to_zalo" };
  }

  return {
    ok: true,
    targetZaloUserId: zaloUserId,
    mappedBy: "sdt",
  };
}

/**
 * Chuẩn hóa nội dung nhắc ký: giữ nguyên số lượng phiếu và đường dẫn OneCDC.
 */
export function buildNhacKyZaloMessage({ recipientName, totalDocs, chiTiet, signUrl, noiDung }) {
  const countStr = String(totalDocs);
  if (noiDung.includes(countStr) && noiDung.includes(signUrl)) {
    return noiDung;
  }

  const detailLines = Object.entries(chiTiet || {}).map(([name, qty]) => `• ${name}: ${qty}`);
  return [
    "ONECDC — NHẮC HOÀN TẤT KÝ PHIẾU",
    "",
    `Kính gửi Anh/Chị ${recipientName},`,
    `Anh/Chị đang có ${totalDocs} phiếu chờ ký trên hệ thống OneCDC.`,
    ...(detailLines.length > 0 ? ["", ...detailLines] : []),
    "",
    `Vui lòng truy cập ${signUrl} để xem và xử lý.`,
  ].join("\n");
}

async function dispatchNhacKyZaloMessage(payload) {
  const {
    trackingId,
    targetZaloUserId,
    userCode,
    isTest,
    recipientName,
    totalDocs,
    chiTiet,
    signUrl,
    noiDung,
  } = payload;

  let deliveryStatus = "failed_zalo_api";
  let zaloErrorCode = null;
  let zaloErrorMsg = null;

  try {
    const messageText = buildNhacKyZaloMessage({
      recipientName,
      totalDocs,
      chiTiet,
      signUrl,
      noiDung,
    });

    const res = await sendTextMessage(targetZaloUserId, messageText);
    zaloErrorCode = typeof res?.error === "number" ? res.error : -1;

    if (zaloErrorCode === 0) {
      deliveryStatus = "sent_oa";
      zaloErrorMsg = null;
    } else {
      deliveryStatus = mapZaloErrorToStatus(zaloErrorCode);
      zaloErrorMsg = res?.message ? String(res.message).slice(0, 200) : `Zalo error ${zaloErrorCode}`;
    }
  } catch (err) {
    deliveryStatus = "failed_zalo_api";
    zaloErrorMsg = err?.message ? String(err.message).slice(0, 200) : "Lỗi kết nối Zalo API";
  }

  try {
    await prisma.signReminderNotification.update({
      where: { trackingId },
      data: {
        deliveryStatus,
        zaloErrorCode,
        zaloErrorMsg,
        processedAt: new Date(),
      },
    });
  } catch (updateErr) {
    console.error(`[Webhook NhacKy] Lỗi cập nhật tracking_id=${trackingId}:`, updateErr.message);
  }

  try {
    await prisma.messageLog.create({
      data: {
        zaloUserId: targetZaloUserId,
        direction: "outbound",
        type: "webhook_nhac_ky",
        content: `[OneCDC NhacKy] tracking_id=${trackingId} | user_code=${userCode || "TEST"} | tong_phieu=${totalDocs} | status=${deliveryStatus}`,
        rawPayload: JSON.stringify({
          tracking_id: trackingId,
          event: "nhac_ky",
          user_code: userCode,
          is_test: isTest,
          tong_phieu: totalDocs,
          delivery_status: deliveryStatus,
          zalo_error_code: zaloErrorCode,
        }),
      },
    });
  } catch (logErr) {
    console.warn(`[Webhook NhacKy] Lỗi ghi MessageLog tracking_id=${trackingId}:`, logErr.message);
  }

  console.log(
    `[Webhook NhacKy] tracking_id=${trackingId} http=202 status=${deliveryStatus} zalo_err=${zaloErrorCode ?? "N/A"}`
  );
}

/**
 * Điều phối HTTP POST /api/webhook/nhac-ky
 */
export async function processNhacKyWebhook(request, options = {}) {
  const { schedule, preParsedBody, skipAuthCheck = false } = options;

  // 1. Xác thực X-Api-Key trước khi xử lý payload
  if (!skipAuthCheck) {
    const auth = await validateOneCdcHeaderKey(request, ["kiemdich", "ketqua"]);
    if (!auth.valid) {
      return NextResponse.json({ success: false, error: "unauthorized" }, { status: 401 });
    }
  }

  // 2. Parse JSON an toàn
  let rawBody = preParsedBody;
  if (rawBody === undefined) {
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json({ success: false, error: "invalid_payload" }, { status: 400 });
    }
  }

  // 3. Validate cấu trúc payload
  const validated = validateNhacKyPayload(rawBody);
  if (!validated.valid) {
    const tid = isPlainObject(rawBody) ? safeTracking(rawBody.tracking_id) : "unknown";
    console.warn(`[Webhook NhacKy] tracking_id=${tid || "unknown"} http=400 status=invalid_payload`);
    return NextResponse.json({ success: false, error: "invalid_payload" }, { status: 400 });
  }

  const data = validated.data;

  // 4. Kiểm tra tracking_id đã tồn tại trước đó (idempotent duplicate)
  try {
    const existing = await prisma.signReminderNotification.findUnique({
      where: { trackingId: data.trackingId },
      select: { id: true },
    });
    if (existing) {
      await prisma.signReminderNotification.updateMany({
        where: { trackingId: data.trackingId },
        data: { duplicateCount: { increment: 1 }, lastDuplicateAt: new Date() },
      });
      console.log(`[Webhook NhacKy] tracking_id=${data.trackingId} http=200 status=duplicate`);
      return NextResponse.json(
        { success: true, status: "duplicate", tracking_id: data.trackingId },
        { status: 200 }
      );
    }
  } catch {
    console.error(`[Webhook NhacKy] tracking_id=${data.trackingId} http=500 db_lookup_error`);
    return NextResponse.json({ success: false, error: "internal_error" }, { status: 500 });
  }

  // 5. Ánh xạ đích nhận Zalo (422 nếu SĐT/đích thử không hợp lệ hoặc chưa liên kết Zalo)
  const resolved = await resolveNhacKyRecipient({
    isTest: data.isTest,
    recipientPhone: data.recipientPhone,
    providedZaloId: data.providedZaloId,
  });

  if (!resolved.ok) {
    console.warn(
      `[Webhook NhacKy] tracking_id=${data.trackingId} http=422 reason=${resolved.reason} user_code=${data.userCode || "null"}`
    );
    return NextResponse.json(
      { success: false, error: "unmapped_recipient", reason: resolved.reason },
      { status: 422 }
    );
  }

  // 6. Lưu hàng đợi bền vững (chống race-condition đồng thời qua UNIQUE trackingId)
  try {
    await prisma.signReminderNotification.create({
      data: {
        trackingId: data.trackingId,
        event: data.event,
        sentAt: data.sentAt,
        remindDate: data.remindDate,
        totalDocs: data.totalDocs,
        detailJson: data.detailJson,
        signUrl: data.signUrl,
        userCode: data.userCode,
        recipientName: data.recipientName,
        recipientPhone: data.recipientPhone,
        targetZaloUserId: resolved.targetZaloUserId,
        isTest: data.isTest,
        httpStatus: 202,
        deliveryStatus: "accepted",
      },
    });
  } catch (dbErr) {
    if (dbErr?.code === "P2002") {
      try {
        await prisma.signReminderNotification.updateMany({
          where: { trackingId: data.trackingId },
          data: { duplicateCount: { increment: 1 }, lastDuplicateAt: new Date() },
        });
      } catch {}
      console.log(`[Webhook NhacKy] tracking_id=${data.trackingId} http=200 status=duplicate`);
      return NextResponse.json(
        { success: true, status: "duplicate", tracking_id: data.trackingId },
        { status: 200 }
      );
    }

    console.error(`[Webhook NhacKy] tracking_id=${data.trackingId} http=500 db_create_error`);
    return NextResponse.json({ success: false, error: "internal_error" }, { status: 500 });
  }

  console.log(`[Webhook NhacKy] tracking_id=${data.trackingId} http=202 status=accepted is_test=${data.isTest}`);

  // 7. Gửi Zalo OA ở nền
  const task = () =>
    dispatchNhacKyZaloMessage({
      ...data,
      targetZaloUserId: resolved.targetZaloUserId,
    }).catch((err) => {
      console.error(`[Webhook NhacKy] Lỗi nền tracking_id=${data.trackingId}:`, err?.message);
    });

  if (typeof schedule === "function") {
    schedule(task);
  } else {
    void task();
  }

  return NextResponse.json(
    {
      success: true,
      status: "accepted",
      tracking_id: data.trackingId,
    },
    { status: 202 }
  );
}
