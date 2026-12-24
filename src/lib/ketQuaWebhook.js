/**
 * Module xử lý Webhook Thông báo Kết quả Khám bệnh & Nhắc Bác sĩ Ký hồ sơ (oneCDC -> ZCDC)
 *
 * Bảo mật & Đối soát (theo đặc tả OneCDC):
 * - Kiểm tra header X-Api-Key bằng timingSafeEqual TRƯỚC khi đọc/xử lý payload.
 * - KHÔNG hardcoded khóa API thật trong mã nguồn.
 * - Chống gửi trùng nguyên tử theo tracking_id (UNIQUE constraint trong PostgreSQL).
 * - TUYỆT ĐỐI KHÔNG lưu khóa API, mã PIN, URL tra cứu chứa UUID, noi_dung hay toàn bộ payload vào log/DB.
 *   Chỉ lưu tracking_id, mã HTTP, thời gian và trạng thái phục vụ đối soát.
 */
import crypto from "crypto";
import { NextResponse } from "next/server.js";
import { prisma } from "./prisma.js";
import { sendTextMessage } from "./zalo.js";
import { findRecipientZalo, normalizePhoneVariants, getExpectedApiKey } from "./kiemDichWebhook.js";

export const ISO_WITH_TZ_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE_YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const TRACKING_ID_REGEX = /^[A-Za-z0-9_-]{8,128}$/;
export const PHONE_10_REGEX = /^0\d{9}$/;
const PIN_8_REGEX = /^\d{8}$/;

export function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

export function isValidCalendarDate(ymd) {
  if (typeof ymd !== "string" || !DATE_YMD_REGEX.test(ymd)) return false;
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function isValidIsoWithTz(str) {
  if (typeof str !== "string") return false;
  const trimmed = str.trim();
  if (!ISO_WITH_TZ_REGEX.test(trimmed)) return false;
  return !Number.isNaN(Date.parse(trimmed));
}

function safeTimingEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function maskTracking(trackingId) {
  return String(trackingId || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128);
}

/**
 * Lấy danh sách API Key hợp lệ cho Webhook Kết quả khám bệnh từ DB hoặc env.
 * Không sử dụng giá trị hardcoded mặc định trong mã nguồn (fail-closed).
 */
export async function getKetQuaConfiguredKey() {
  try {
    const cfg = await prisma.systemConfig.findUnique({
      where: { key: "onecdc_ketqua_webhook_api_key" },
    });
    if (cfg?.value?.trim()) {
      return cfg.value.trim();
    }
  } catch (err) {
    console.warn("[Webhook KetQua] Lỗi đọc cấu hình khóa:", err.message);
  }

  if (process.env.ONECDC_KETQUA_WEBHOOK_API_KEY?.trim()) {
    return process.env.ONECDC_KETQUA_WEBHOOK_API_KEY.trim();
  }

  return "";
}

/**
 * Lấy tất cả API Key hợp lệ cho luồng OneCDC tổng hợp (/webhook hoặc /nhac-bs-ky)
 */
export async function getAllConfiguredOneCdcKeys() {
  const keys = [];
  const ketQuaKey = await getKetQuaConfiguredKey();
  if (ketQuaKey) keys.push({ scope: "ketqua", key: ketQuaKey });

  try {
    const kdCfg = await prisma.systemConfig.findUnique({
      where: { key: "onecdc_webhook_api_key" },
    });
    if (kdCfg?.value?.trim()) {
      keys.push({ scope: "kiemdich", key: kdCfg.value.trim() });
    } else {
      const expectedKdKey = await getExpectedApiKey();
      if (expectedKdKey) keys.push({ scope: "kiemdich", key: expectedKdKey });
    }
  } catch {}

  if (process.env.ONECDC_WEBHOOK_API_KEY?.trim()) {
    keys.push({ scope: "kiemdich", key: process.env.ONECDC_WEBHOOK_API_KEY.trim() });
  }

  return keys;
}

/**
 * Xác thực X-Api-Key cho endpoint Kết quả khám bệnh (chỉ chấp nhận header X-Api-Key).
 */
export async function validateKetQuaApiKey(request) {
  const providedKey = request.headers.get("x-api-key")?.trim() || "";
  if (!providedKey) return false;

  const expectedKey = await getKetQuaConfiguredKey();
  if (!expectedKey) {
    console.warn("[Webhook KetQua] Chưa cấu hình onecdc_ketqua_webhook_api_key trong Hệ thống.");
    return false;
  }

  return safeTimingEqual(providedKey, expectedKey);
}

/**
 * Kiểm tra X-Api-Key khớp với một trong các khóa OneCDC đã cấu hình (dùng cho router /webhook hoặc /nhac-bs-ky)
 */
export async function validateOneCdcHeaderKey(request, allowedScopes = ["ketqua", "kiemdich"]) {
  const providedKey = request.headers.get("x-api-key")?.trim() || "";
  if (!providedKey) return { valid: false, matchedScope: null };

  const allKeys = await getAllConfiguredOneCdcKeys();
  for (const item of allKeys) {
    if (allowedScopes.includes(item.scope) && safeTimingEqual(providedKey, item.key)) {
      return { valid: true, matchedScope: item.scope };
    }
  }
  return { valid: false, matchedScope: null };
}

/**
 * Kiểm tra nghiêm ngặt toàn bộ các trường bắt buộc của sự kiện thong_bao_ket_qua
 */
export function validateKetQuaPayload(rawBody) {
  if (!isPlainObject(rawBody)) return { valid: false };

  const { event, tracking_id, sent_at, recipient, luot_kham, tra_cuu, noi_dung } = rawBody;

  if (event !== "thong_bao_ket_qua") return { valid: false };

  if (typeof tracking_id !== "string") return { valid: false };
  const cleanTrackingId = tracking_id.trim();
  if (!TRACKING_ID_REGEX.test(cleanTrackingId)) return { valid: false };

  if (!isValidIsoWithTz(sent_at)) return { valid: false };

  // Validate recipient (ten, sdt dạng chuỗi 10 số 0xxxxxxxxx)
  if (!isPlainObject(recipient)) return { valid: false };
  if (typeof recipient.ten !== "string" || recipient.ten.trim().length === 0) return { valid: false };
  if (typeof recipient.sdt !== "string" || !PHONE_10_REGEX.test(recipient.sdt.trim())) return { valid: false };

  // Validate luot_kham (id nguyên > 0, so_tiep_nhan, ngay_kham YYYY-MM-DD)
  if (!isPlainObject(luot_kham)) return { valid: false };
  if (typeof luot_kham.id !== "number" || !Number.isInteger(luot_kham.id) || luot_kham.id <= 0) {
    return { valid: false };
  }
  if (typeof luot_kham.so_tiep_nhan !== "string" || luot_kham.so_tiep_nhan.trim().length === 0) {
    return { valid: false };
  }
  if (typeof luot_kham.ngay_kham !== "string" || !isValidCalendarDate(luot_kham.ngay_kham.trim())) {
    return { valid: false };
  }

  // Validate tra_cuu (url hợp lệ, pin ĐÚNG 8 chữ số giữ số 0 đầu, het_han ISO 8601 có múi giờ)
  if (!isPlainObject(tra_cuu)) return { valid: false };
  if (typeof tra_cuu.url !== "string" || tra_cuu.url.trim().length === 0 || /\s/.test(tra_cuu.url.trim())) {
    return { valid: false };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(tra_cuu.url.trim());
  } catch {
    return { valid: false };
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return { valid: false };
  }

  if (typeof tra_cuu.pin !== "string" || !PIN_8_REGEX.test(tra_cuu.pin)) {
    return { valid: false };
  }

  if (!isValidIsoWithTz(tra_cuu.het_han)) return { valid: false };

  // Validate noi_dung
  if (typeof noi_dung !== "string" || noi_dung.trim().length === 0) return { valid: false };

  return {
    valid: true,
    data: {
      event: "thong_bao_ket_qua",
      trackingId: cleanTrackingId,
      sentAt: new Date(sent_at.trim()),
      recipientName: recipient.ten.trim(),
      recipientPhone: recipient.sdt.trim(),
      visitId: luot_kham.id,
      admissionCode: luot_kham.so_tiep_nhan.trim(),
      visitDate: luot_kham.ngay_kham.trim(),
      lookupUrl: tra_cuu.url.trim(),
      pin: tra_cuu.pin, // Giữ nguyên chuỗi 8 ký tự số, chỉ dùng trong RAM để gửi Zalo
      pinExpiresAt: new Date(tra_cuu.het_han.trim()),
      noiDung: noi_dung.trim(),
    },
  };
}

/**
 * Chuẩn hóa nội dung tin nhắn Zalo: giữ nguyên hoàn toàn mã PIN 8 chữ số và URL tra cứu OneCDC cấp.
 */
export function buildResultZaloMessage({ recipientName, admissionCode, lookupUrl, pin, pinExpiresAt, noiDung }) {
  const hasExactPin = noiDung.includes(pin);
  const hasExactUrl = noiDung.includes(lookupUrl);

  if (hasExactPin && hasExactUrl) {
    return noiDung;
  }

  const formattedExpiry = new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(pinExpiresAt);

  return [
    `[CDC Đà Nẵng] Kính gửi ${recipientName}, hồ sơ khám bệnh (${admissionCode}) của bạn đã có kết quả.`,
    `Mã PIN của bạn là: ${pin}`,
    `Vui lòng truy cập ${lookupUrl} để xem kết quả.`,
    `PIN có hiệu lực đến ${formattedExpiry}. Vui lòng giữ kín mã PIN.`,
  ].join("\n");
}

function normalizeDigitsToLocal0(phone) {
  const digits = String(phone || "").replace(/[^\d]/g, "");
  if (!digits) return "";
  if (digits.startsWith("84") && digits.length >= 11) {
    return "0" + digits.slice(2);
  }
  if (digits.length === 9) {
    return "0" + digits;
  }
  return digits;
}

async function findInFollowerByPhone(variants, canonicalTarget) {
  const follower = await prisma.follower.findFirst({
    where: { phone: { in: variants } },
    orderBy: [{ lastSeenAt: "desc" }, { followedAt: "desc" }],
    select: { zaloUserId: true },
  });
  if (follower?.zaloUserId) return follower.zaloUserId;

  if (canonicalTarget.length >= 4) {
    const candidates = await prisma.follower.findMany({
      where: { phone: { endsWith: canonicalTarget.slice(-4) } },
      orderBy: [{ lastSeenAt: "desc" }, { followedAt: "desc" }],
      select: { zaloUserId: true, phone: true },
      take: 25,
    });
    const exact = candidates.find((c) => normalizeDigitsToLocal0(c.phone) === canonicalTarget);
    if (exact?.zaloUserId) return exact.zaloUserId;
  }
  return null;
}

async function findInStaffByPhone(variants, canonicalTarget) {
  const staff = await prisma.staffZaloLink.findFirst({
    where: { phone: { in: variants } },
    select: { zaloUserId: true },
  });
  if (staff?.zaloUserId) return staff.zaloUserId;

  if (canonicalTarget.length >= 4) {
    const candidates = await prisma.staffZaloLink.findMany({
      where: { phone: { endsWith: canonicalTarget.slice(-4) } },
      select: { zaloUserId: true, phone: true },
      take: 25,
    });
    const exact = candidates.find((c) => normalizeDigitsToLocal0(c.phone) === canonicalTarget);
    if (exact?.zaloUserId) return exact.zaloUserId;
  }
  return null;
}

/**
 * Tìm zaloUserId theo SĐT (hỗ trợ cả trường hợp SĐT trong DB có khoảng trắng hoặc dấu chấm).
 * @param {string} rawPhone
 * @param {{ preferStaff?: boolean }} options
 */
export async function findZaloIdByPhone(rawPhone, { preferStaff = false } = {}) {
  const variants = normalizePhoneVariants(rawPhone);
  const canonicalTarget = normalizeDigitsToLocal0(rawPhone);
  if (!canonicalTarget) return null;

  if (preferStaff) {
    return (await findInStaffByPhone(variants, canonicalTarget)) || findInFollowerByPhone(variants, canonicalTarget);
  }
  return (await findInFollowerByPhone(variants, canonicalTarget)) || findInStaffByPhone(variants, canonicalTarget);
}

/**
 * Tìm zaloUserId người nhận theo SĐT cho luồng trả kết quả bệnh nhân.
 */
export async function findPatientZaloByPhone(rawPhone) {
  return findZaloIdByPhone(rawPhone, { preferStaff: false });
}

export function mapZaloErrorToStatus(errorCode) {
  switch (Number(errorCode)) {
    case 0:
      return "sent_oa";
    case -201:
      return "failed_not_followed";
    case -221:
      return "failed_expired_7d";
    default:
      return "failed_zalo_api";
  }
}

async function writeSafeResultAuditLog({ trackingId, admissionCode, zaloUserId, deliveryStatus, zaloErrorCode }) {
  try {
    await prisma.messageLog.create({
      data: {
        zaloUserId: zaloUserId || "__not_linked__",
        direction: "outbound",
        type: "webhook_ketqua",
        content: `[OneCDC KQKB] tracking_id=${trackingId} | so_tiep_nhan=${admissionCode} | status=${deliveryStatus}`,
        rawPayload: JSON.stringify({
          tracking_id: trackingId,
          so_tiep_nhan: admissionCode,
          delivery_status: deliveryStatus,
          zalo_error_code: zaloErrorCode ?? null,
        }),
      },
    });
  } catch (err) {
    console.warn(`[Webhook KetQua] Lỗi ghi MessageLog cho tracking_id=${trackingId}:`, err.message);
  }
}

/**
 * Tác vụ gửi tin Zalo chạy nền sau khi đã tiếp nhận bền vững vào DB.
 * Không lưu PIN/URL/noi_dung sau khi gửi xong.
 */
export async function dispatchResultZaloMessage(data) {
  const {
    trackingId,
    recipientName,
    recipientPhone,
    admissionCode,
    lookupUrl,
    pin,
    pinExpiresAt,
    noiDung,
  } = data;

  let deliveryStatus = "failed_zalo_api";
  let deliveryChannel = null;
  let matchedZaloUserId = null;
  let zaloErrorCode = null;
  let zaloErrorMsg = null;

  try {
    matchedZaloUserId = await findPatientZaloByPhone(recipientPhone);

    if (!matchedZaloUserId) {
      deliveryStatus = "not_linked";
      zaloErrorMsg = "SĐT chưa liên kết tài khoản Zalo OA";
    } else {
      const messageText = buildResultZaloMessage({
        recipientName,
        admissionCode,
        lookupUrl,
        pin,
        pinExpiresAt,
        noiDung,
      });

      const res = await sendTextMessage(matchedZaloUserId, messageText);
      zaloErrorCode = typeof res?.error === "number" ? res.error : -1;

      if (zaloErrorCode === 0) {
        deliveryStatus = "sent_oa";
        deliveryChannel = "oa";
        zaloErrorMsg = null;
      } else {
        deliveryStatus = mapZaloErrorToStatus(zaloErrorCode);
        zaloErrorMsg = res?.message ? String(res.message).slice(0, 200) : `Zalo error ${zaloErrorCode}`;
      }
    }
  } catch (err) {
    deliveryStatus = "failed_zalo_api";
    zaloErrorMsg = err?.message ? String(err.message).slice(0, 200) : "Lỗi kết nối Zalo API";
  }

  try {
    await prisma.resultNotification.update({
      where: { trackingId },
      data: {
        deliveryStatus,
        deliveryChannel,
        zaloUserId: matchedZaloUserId,
        zaloErrorCode,
        zaloErrorMsg,
        processedAt: new Date(),
      },
    });
  } catch (updateErr) {
    console.error(`[Webhook KetQua] Lỗi cập nhật trạng thái tracking_id=${trackingId}:`, updateErr.message);
  }

  await writeSafeResultAuditLog({
    trackingId,
    admissionCode,
    zaloUserId: matchedZaloUserId,
    deliveryStatus,
    zaloErrorCode,
  });

  console.log(
    `[Webhook KetQua] tracking_id=${trackingId} http=202 status=${deliveryStatus} zalo_err=${zaloErrorCode ?? "N/A"}`
  );
}

/**
 * Xử lý HTTP POST cho sự kiện thong_bao_ket_qua.
 * Tuân thủ chặt chẽ mục 5 & 6 tài liệu OneCDC.
 */
export async function processKetQuaWebhook(request, options = {}) {
  const { schedule, preParsedBody, skipAuthCheck = false } = options;

  // 1. Kiểm tra X-Api-Key TRƯỚC khi xử lý body
  if (!skipAuthCheck) {
    const isAuthorized = await validateKetQuaApiKey(request);
    if (!isAuthorized) {
      return NextResponse.json(
        { success: false, error: "unauthorized" },
        { status: 401 }
      );
    }
  }

  // 2. Parse JSON an toàn (không log raw body nếu lỗi)
  let rawBody = preParsedBody;
  if (rawBody === undefined) {
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: "invalid_payload" },
        { status: 400 }
      );
    }
  }

  // 3. Validate toàn bộ các trường bắt buộc
  const validated = validateKetQuaPayload(rawBody);
  if (!validated.valid) {
    const safeTracking = isPlainObject(rawBody) && typeof rawBody.tracking_id === "string"
      ? maskTracking(rawBody.tracking_id)
      : "unknown";
    console.warn(`[Webhook KetQua] tracking_id=${safeTracking} http=400 status=invalid_payload`);
    return NextResponse.json(
      { success: false, error: "invalid_payload" },
      { status: 400 }
    );
  }

  const data = validated.data;

  // 4. Lưu hàng đợi bền vững & chống trùng nguyên tử theo tracking_id (UNIQUE)
  try {
    await prisma.resultNotification.create({
      data: {
        trackingId: data.trackingId,
        event: data.event,
        sentAt: data.sentAt,
        visitId: data.visitId,
        admissionCode: data.admissionCode,
        visitDate: data.visitDate,
        recipientName: data.recipientName,
        recipientPhone: data.recipientPhone,
        pinExpiresAt: data.pinExpiresAt,
        httpStatus: 202,
        deliveryStatus: "accepted",
      },
    });
  } catch (dbErr) {
    if (dbErr?.code === "P2002") {
      try {
        await prisma.resultNotification.updateMany({
          where: { trackingId: data.trackingId },
          data: {
            duplicateCount: { increment: 1 },
            lastDuplicateAt: new Date(),
          },
        });
      } catch {}

      console.log(`[Webhook KetQua] tracking_id=${data.trackingId} http=200 status=duplicate`);
      return NextResponse.json(
        {
          success: true,
          tracking_id: data.trackingId,
          status: "duplicate",
        },
        { status: 200 }
      );
    }

    console.error(`[Webhook KetQua] tracking_id=${data.trackingId} http=500 status=db_error`);
    return NextResponse.json(
      { success: false, error: "internal_error" },
      { status: 500 }
    );
  }

  console.log(`[Webhook KetQua] tracking_id=${data.trackingId} http=202 status=accepted`);

  // 5. Đẩy xử lý gửi tin Zalo sang nền (PIN chỉ tồn tại trong RAM trong lúc gửi)
  const task = () =>
    dispatchResultZaloMessage(data).catch((err) => {
      console.error(`[Webhook KetQua] Lỗi nền tracking_id=${data.trackingId}:`, err?.message);
    });

  if (typeof schedule === "function") {
    schedule(task);
  } else {
    void task();
  }

  return NextResponse.json(
    {
      success: true,
      tracking_id: data.trackingId,
      status: "accepted",
    },
    { status: 202 }
  );
}

/**
 * Xử lý Thông báo 1: Nhắc Bác sĩ ký hồ sơ (event = nhac_bs_ky_ho_so)
 * Hỗ trợ nhắc 1 hồ sơ hoặc gộp mảng nhiều hồ sơ trong 1 tin nhắn Zalo.
 */
export async function processNhacBsKyWebhook(request, options = {}) {
  const { preParsedBody, skipAuthCheck = false } = options;

  if (!skipAuthCheck) {
    const auth = await validateOneCdcHeaderKey(request, ["ketqua", "kiemdich"]);
    if (!auth.valid) {
      return NextResponse.json(
        { success: false, error: "unauthorized" },
        { status: 401 }
      );
    }
  }

  let body = preParsedBody;
  if (body === undefined) {
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: "invalid_payload" },
        { status: 400 }
      );
    }
  }

  if (!isPlainObject(body)) {
    return NextResponse.json({ success: false, error: "invalid_payload" }, { status: 400 });
  }

  const event = body.event || "nhac_bs_ky_ho_so";
  if (event !== "nhac_bs_ky_ho_so" && event !== "nhac_ky_ho_so") {
    return NextResponse.json({ success: false, error: "invalid_payload" }, { status: 400 });
  }

  const recipient = body.recipient;
  if (!isPlainObject(recipient) || (!recipient.sdt && !recipient.ten)) {
    return NextResponse.json({ success: false, error: "invalid_payload" }, { status: 400 });
  }

  const trackingId =
    typeof body.tracking_id === "string" && TRACKING_ID_REGEX.test(body.tracking_id.trim())
      ? body.tracking_id.trim()
      : null;

  if (trackingId) {
    const existed = await prisma.messageLog.findFirst({
      where: {
        type: "webhook_nhac_bs_ky",
        rawPayload: { contains: `"tracking_id":"${trackingId}"` },
      },
      select: { id: true },
    });
    if (existed) {
      return NextResponse.json({
        success: true,
        tracking_id: trackingId,
        status: "duplicate",
      });
    }
  }

  const staffTarget = await findRecipientZalo(recipient);
  if (!staffTarget.found) {
    await prisma.messageLog.create({
      data: {
        zaloUserId: "__not_linked__",
        direction: "outbound",
        type: "webhook_nhac_bs_ky",
        content: `[Chưa liên kết Zalo] Nhắc BS ký hồ sơ: ${recipient.ten || ""}`,
        rawPayload: JSON.stringify({
          tracking_id: trackingId,
          event,
          status: "recipient_not_linked",
        }),
      },
    }).catch(() => {});

    return NextResponse.json({
      success: false,
      status: "recipient_not_linked",
      message: staffTarget.reason,
      ...(trackingId && { tracking_id: trackingId }),
    });
  }

  const records = Array.isArray(body.ho_so)
    ? body.ho_so
    : isPlainObject(body.ho_so)
      ? [body.ho_so]
      : [];

  let messageText = typeof body.noi_dung === "string" && body.noi_dung.trim()
    ? body.noi_dung.trim()
    : "";

  if (!messageText) {
    const lines = [
      "📝 NHẮC BÁC SĨ KÝ DUYỆT HỒ SƠ",
      "━━━━━━━━━━━━━━━━━━━━━━",
      `Kính gửi: ${recipient.ten || staffTarget.name || "Bác sĩ"}`,
      "",
      records.length > 0
        ? `Hiện có ${records.length} hồ sơ đang chờ ký số SmartCA trên oneCDC:`
        : "Bạn có hồ sơ đang chờ ký duyệt trên phần mềm oneCDC.",
    ];

    records.slice(0, 10).forEach((rec, idx) => {
      const code = rec.ma_ho_so || rec.so_tiep_nhan || `#${rec.id || idx + 1}`;
      const patient = rec.ten_benh_nhan ? ` - ${rec.ten_benh_nhan}` : "";
      const svc = rec.loai_dich_vu ? ` (${rec.loai_dich_vu})` : "";
      lines.push(`• ${code}${patient}${svc}`);
    });

    if (records.length > 10) {
      lines.push(`... và ${records.length - 10} hồ sơ khác.`);
    }

    if (typeof body.url_ky_ho_so === "string" && body.url_ky_ho_so.trim()) {
      lines.push("", `🔗 Truy cập ký duyệt: ${body.url_ky_ho_so.trim()}`);
    } else {
      lines.push("", "👉 Vui lòng vào phần mềm oneCDC kiểm tra và ký duyệt.");
    }

    messageText = lines.join("\n");
  }

  if (staffTarget.isFallback) {
    messageText =
      `⚠️ [CHUYỂN TIẾP DỰ PHÒNG]\nBác sĩ chỉ định: ${recipient.ten || "N/A"} chưa liên kết Zalo.\n\n` +
      messageText;
  }

  let zaloResult = null;
  let sendError = null;
  try {
    zaloResult = await sendTextMessage(staffTarget.zaloUserId, messageText);
    if (zaloResult?.error !== 0) {
      sendError = zaloResult?.message || `Lỗi Zalo API mã ${zaloResult?.error}`;
    }
  } catch (err) {
    sendError = err.message;
  }

  await prisma.messageLog.create({
    data: {
      zaloUserId: staffTarget.zaloUserId,
      direction: "outbound",
      type: "webhook_nhac_bs_ky",
      content: messageText.substring(0, 500),
      rawPayload: JSON.stringify({
        tracking_id: trackingId,
        event,
        record_count: records.length,
        zalo_error_code: zaloResult?.error ?? null,
        sendError,
      }),
    },
  }).catch(() => {});

  return NextResponse.json({
    success: !sendError,
    status: sendError ? "zalo_send_failed" : "sent",
    ...(trackingId && { tracking_id: trackingId }),
    matchedStaff: staffTarget.name,
    zaloErrorCode: zaloResult?.error ?? null,
    ...(sendError && { error: sendError }),
  });
}
