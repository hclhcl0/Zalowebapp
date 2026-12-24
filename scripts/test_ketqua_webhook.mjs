import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  validateKetQuaPayload,
  buildResultZaloMessage,
  findPatientZaloByPhone,
  processKetQuaWebhook,
  processNhacBsKyWebhook,
  validateKetQuaApiKey,
} from "../src/lib/ketQuaWebhook.js";
import { prisma } from "../src/lib/prisma.js";

function makeMockRequest(body, headers = {}) {
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) ?? null,
    },
    json: async () => {
      if (typeof body === "string") return JSON.parse(body);
      return body;
    },
  };
}

async function main() {
  console.log("=== BẮT ĐẦU KIỂM THỬ WEBHOOK ONECDC KẾT QUẢ KHÁM BỆNH ===");

  // Kiểm tra trạng thái cấu hình key trong DB trước
  const existingDbKey = await prisma.systemConfig.findUnique({
    where: { key: "onecdc_ketqua_webhook_api_key" },
  });

  // Nếu DB chưa có key thật, gán key test tạm thời trong ENV (nếu DB có thì dùng header khớp key đó chỉ trong test RAM)
  const testKey = existingDbKey?.value?.trim() || ("ephemeral_test_" + crypto.randomBytes(12).toString("hex"));
  if (!existingDbKey?.value?.trim()) {
    process.env.ONECDC_KETQUA_WEBHOOK_API_KEY = testKey;
  }

  // Test 1: Validate X-Api-Key
  console.log("[Test 1] Kiểm tra xác thực X-Api-Key...");
  assert.equal(await validateKetQuaApiKey(makeMockRequest({}, {})), false, "Thiếu key phải từ chối");
  assert.equal(
    await validateKetQuaApiKey(makeMockRequest({}, { "X-Api-Key": "wrong_key" })),
    false,
    "Sai key phải từ chối"
  );
  assert.equal(
    await validateKetQuaApiKey(makeMockRequest({}, { "X-Api-Key": testKey })),
    true,
    "Đúng key phải cho phép"
  );

  const basePayload = {
    event: "thong_bao_ket_qua",
    tracking_id: "test_" + crypto.randomBytes(12).toString("hex"),
    sent_at: "2026-12-24T07:40:53+07:00",
    recipient: {
      ten: "Nguyễn Văn Test",
      sdt: "0999999998",
    },
    luot_kham: {
      id: 1234,
      so_tiep_nhan: "TN-TEST-001234",
      ngay_kham: "2026-12-24",
    },
    tra_cuu: {
      url: "https://dnonecdc.kclgroup.vn/ket-qua/luot/11111111-1111-4111-8111-111111111111",
      pin: "00123456",
      het_han: "2027-01-23T07:40:53+07:00",
    },
    noi_dung:
      "[CDC Đà Nẵng] Bạn đã có kết quả khám bệnh. Mã PIN của bạn là 00123456. Vui lòng truy cập https://dnonecdc.kclgroup.vn/ket-qua/luot/11111111-1111-4111-8111-111111111111 để xem kết quả.",
  };

  // Test 2: Strict payload validation
  console.log("[Test 2] Kiểm tra validate dữ liệu chặt chẽ...");
  assert.equal(validateKetQuaPayload(basePayload).valid, true, "Payload chuẩn phải hợp lệ");

  const badPhoneInt = structuredClone(basePayload);
  badPhoneInt.recipient.sdt = 905123456;
  assert.equal(validateKetQuaPayload(badPhoneInt).valid, false, "SDT dạng số phải bị từ chối");

  const badPin7 = structuredClone(basePayload);
  badPin7.tra_cuu.pin = "0123456";
  assert.equal(validateKetQuaPayload(badPin7).valid, false, "PIN 7 chữ số phải bị từ chối");

  const badPinInt = structuredClone(basePayload);
  badPinInt.tra_cuu.pin = 123456;
  assert.equal(validateKetQuaPayload(badPinInt).valid, false, "PIN dạng integer phải bị từ chối");

  const badUrl = structuredClone(basePayload);
  badUrl.tra_cuu.url = "ftp://example.com";
  assert.equal(validateKetQuaPayload(badUrl).valid, false, "URL không phải http(s) phải bị từ chối");

  const badDate = structuredClone(basePayload);
  badDate.luot_kham.ngay_kham = "2026-02-30";
  assert.equal(validateKetQuaPayload(badDate).valid, false, "Ngày không tồn tại phải bị từ chối");

  // Test 3: Bảo toàn PIN (có số 0 đầu) và URL
  console.log("[Test 3] Kiểm tra bảo toàn mã PIN và URL trong tin nhắn...");
  const msg1 = buildResultZaloMessage(validateKetQuaPayload(basePayload).data);
  assert.ok(msg1.includes("00123456"), "Phải giữ nguyên số 0 đầu của PIN 00123456");
  assert.ok(msg1.includes(basePayload.tra_cuu.url), "Phải giữ nguyên URL tra cứu");

  const fallbackPayload = structuredClone(basePayload);
  fallbackPayload.noi_dung = "Nội dung thiếu PIN và URL";
  const msg2 = buildResultZaloMessage(validateKetQuaPayload(fallbackPayload).data);
  assert.ok(msg2.includes("00123456"), "Fallback vẫn phải giữ nguyên PIN 00123456");
  assert.ok(msg2.includes(basePayload.tra_cuu.url), "Fallback vẫn phải giữ nguyên URL");

  // Test 4: Tìm kiếm SĐT hỗ trợ khoảng trắng trong DB (read-only)
  console.log("[Test 4] Kiểm tra tìm kiếm Zalo ID qua SĐT có khoảng trắng trong DB...");
  const matchedLuong = await findPatientZaloByPhone("0935593353");
  assert.equal(matchedLuong, "4463357893270406831", "Phải tìm được SĐT 0935593353");
  const matchedSpacedPhone = await findPatientZaloByPhone("0935140995");
  assert.equal(matchedSpacedPhone, "7010959017471212721", "Phải tìm được SĐT có khoảng trắng trong DB ('093 5140995')");

  // Test 5: HTTP 401, 400, 202, 200 duplicate (bao gồm đồng thời) & kiểm tra không lưu PIN/URL vào DB/log
  console.log("[Test 5] Kiểm tra luồng end-to-end 401 / 400 / 202 / 200 duplicate & bảo mật không lưu PIN...");
  const tid = basePayload.tracking_id;
  try {
    const res401 = await processKetQuaWebhook(
      makeMockRequest(basePayload, { "X-Api-Key": "invalid" })
    );
    assert.equal(res401.status, 401);
    assert.deepEqual(await res401.json(), { success: false, error: "unauthorized" });

    const res400 = await processKetQuaWebhook(
      makeMockRequest({ event: "thong_bao_ket_qua" }, { "X-Api-Key": testKey })
    );
    assert.equal(res400.status, 400);
    assert.deepEqual(await res400.json(), { success: false, error: "invalid_payload" });

    // Giả lập 3 request cùng tracking_id bắn ĐỒNG THỜI
    const bgTasks = [];
    const schedule = (fn) => bgTasks.push(fn());

    const [r1, r2, r3] = await Promise.all([
      processKetQuaWebhook(makeMockRequest(basePayload, { "X-Api-Key": testKey }), { schedule }),
      processKetQuaWebhook(makeMockRequest(basePayload, { "X-Api-Key": testKey }), { schedule }),
      processKetQuaWebhook(makeMockRequest(basePayload, { "X-Api-Key": testKey }), { schedule }),
    ]);

    const statuses = [r1.status, r2.status, r3.status].sort();
    assert.deepEqual(statuses, [200, 200, 202], "3 request đồng thời phải có đúng 1 cái 202 và 2 cái 200 duplicate");

    await Promise.all(bgTasks);

    const savedRow = await prisma.resultNotification.findUnique({ where: { trackingId: tid } });
    assert.ok(savedRow, "Phải lưu bản ghi đối soát trong ResultNotification");
    assert.equal(savedRow.deliveryStatus, "not_linked", "SDT giả định phải ghi trạng thái not_linked");
    assert.equal(savedRow.duplicateCount, 2, "Phải ghi nhận đúng 2 lần gửi trùng đồng thời");

    // Đảm bảo PIN, URL, noi_dung KHÔNG xuất hiện trong bản ghi DB hay MessageLog
    const serializedRow = JSON.stringify(savedRow);
    assert.ok(!serializedRow.includes("00123456"), "ResultNotification KHÔNG được lưu mã PIN");
    assert.ok(!serializedRow.includes("dnonecdc.kclgroup.vn"), "ResultNotification KHÔNG được lưu URL chứa UUID");

    const msgLogs = await prisma.messageLog.findMany({
      where: { type: "webhook_ketqua", rawPayload: { contains: tid } },
    });
    assert.equal(msgLogs.length, 1, "Chỉ được có 1 log xử lý duy nhất dù nhận 3 request đồng thời");
    const serializedLog = JSON.stringify(msgLogs[0]);
    assert.ok(!serializedLog.includes("00123456"), "MessageLog KHÔNG được lưu mã PIN");
    assert.ok(!serializedLog.includes("dnonecdc.kclgroup.vn"), "MessageLog KHÔNG được lưu URL chứa UUID");
  } finally {
    await prisma.resultNotification.deleteMany({ where: { trackingId: tid } }).catch(() => {});
    await prisma.messageLog.deleteMany({
      where: { type: "webhook_ketqua", rawPayload: { contains: tid } },
    }).catch(() => {});
  }

  // Test 6: Kiểm tra Nhắc Bác sĩ ký hồ sơ (nhac_bs_ky_ho_so)
  console.log("[Test 6] Kiểm tra luồng Nhắc Bác sĩ ký hồ sơ (nhac_bs_ky_ho_so)...");
  const bsTid = "test_bs_" + crypto.randomBytes(8).toString("hex");
  try {
    const bsPayload = {
      event: "nhac_bs_ky_ho_so",
      tracking_id: bsTid,
      recipient: { ten: "BS Giả Định Test", sdt: "0999999997" },
      ho_so: [{ ma_ho_so: "TN-TEST-002", ten_benh_nhan: "BN Test", loai_dich_vu: "Xét nghiệm" }],
    };
    const bs401 = await processNhacBsKyWebhook(makeMockRequest(bsPayload, { "X-Api-Key": "wrong" }));
    assert.equal(bs401.status, 401);

    const bsRes = await processNhacBsKyWebhook(makeMockRequest(bsPayload, { "X-Api-Key": testKey }));
    assert.equal(bsRes.status, 200);
    const bsJson = await bsRes.json();
    assert.equal(bsJson.status, "recipient_not_linked");
  } finally {
    await prisma.messageLog.deleteMany({
      where: { type: "webhook_nhac_bs_ky", rawPayload: { contains: bsTid } },
    }).catch(() => {});
  }

  console.log("✅ TẤT CẢ KIỂM THỬ ĐÃ ĐẠT 100%!");
}

main()
  .catch((err) => {
    console.error("❌ KIỂM THỬ THẤT BẠI:", err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
