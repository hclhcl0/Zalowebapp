import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  validateNhacKyPayload,
  resolveNhacKyRecipient,
  buildNhacKyZaloMessage,
  processNhacKyWebhook,
} from "../src/lib/nhacKyWebhook.js";
import { prisma } from "../src/lib/prisma.js";

function makeMockRequest(body, headers = {}) {
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) ?? null,
    },
    json: async () => body,
  };
}

async function main() {
  console.log("=== BẮT ĐẦU KIỂM THỬ WEBHOOK NHẮC KÝ (nhac_ky) ===");

  // Lấy khóa hiện có trong DB (không in ra log) hoặc gán khóa tạm vào ENV nếu chưa có
  const existingKd = await prisma.systemConfig.findUnique({ where: { key: "onecdc_webhook_api_key" } });
  const existingKq = await prisma.systemConfig.findUnique({ where: { key: "onecdc_ketqua_webhook_api_key" } });
  const apiKey = existingKd?.value?.trim() || existingKq?.value?.trim() || ("ephemeral_nhac_ky_" + crypto.randomBytes(12).toString("hex"));
  if (!existingKd?.value?.trim() && !existingKq?.value?.trim()) {
    process.env.ONECDC_WEBHOOK_API_KEY = apiKey;
  }

  const suffix = crypto.randomBytes(6).toString("hex");
  const fakeStaffZaloId = "999000999" + String(Math.floor(1000000000 + Math.random() * 8999999999));
  const tempUserCode = "TEST_BS_" + suffix.toUpperCase();
  const tidProd = "test_nhac_ky_prod_" + suffix;
  const tidTest = "test_nhac_ky_test_" + suffix;

  const basePayload = {
    event: "nhac_ky",
    tracking_id: tidProd,
    sent_at: "2026-12-25T16:00:00+07:00",
    recipient: {
      user_code: tempUserCode,
      ten: "Bác sĩ thử nghiệm",
      zalo_user_id: "ZALO_ID_GIA_MINH_HOA",
    },
    nhac_ky: {
      ngay_nhac: "2026-12-25",
      tong_phieu: 3,
      chi_tiet: {
        "Phiếu khám bệnh": 2,
        "XNHL - Phiếu kết quả (ký C1)": 1,
      },
      url: "https://dnonecdc.kclgroup.vn",
    },
    is_test: false,
    noi_dung:
      "ONECDC — NHẮC HOÀN TẤT KÝ PHIẾU\n\nKính gửi Anh/Chị Bác sĩ thử nghiệm,\nAnh/Chị đang có 3 phiếu chờ ký trên hệ thống OneCDC.\n\nVui lòng truy cập https://dnonecdc.kclgroup.vn, đăng nhập và vào Ký số → Ký số đích danh → Chưa ký để xem và xử lý.",
  };

  try {
    // Test 1: Validate payload
    console.log("[Test 1] Kiểm tra validate cấu trúc payload nhac_ky...");
    assert.equal(validateNhacKyPayload(basePayload).valid, true);

    const badEvent = structuredClone(basePayload);
    badEvent.event = "other";
    assert.equal(validateNhacKyPayload(badEvent).valid, false);

    const badIsTest = structuredClone(basePayload);
    badIsTest.is_test = "false";
    assert.equal(validateNhacKyPayload(badIsTest).valid, false);

    const badTongPhieu = structuredClone(basePayload);
    badTongPhieu.nhac_ky.tong_phieu = -1;
    assert.equal(validateNhacKyPayload(badTongPhieu).valid, false);

    const badChiTiet = structuredClone(basePayload);
    badChiTiet.nhac_ky.chi_tiet = { A: "bad" };
    assert.equal(validateNhacKyPayload(badChiTiet).valid, false);

    // Test 2: Bảo toàn số lượng & đường dẫn trong nội dung gửi Zalo
    console.log("[Test 2] Kiểm tra bảo toàn tổng phiếu và URL...");
    const msg1 = buildNhacKyZaloMessage(validateNhacKyPayload(basePayload).data);
    assert.ok(msg1.includes("3") && msg1.includes("https://dnonecdc.kclgroup.vn"));

    const fallback = validateNhacKyPayload({ ...basePayload, noi_dung: "Thông báo ngắn" }).data;
    const msg2 = buildNhacKyZaloMessage(fallback);
    assert.ok(msg2.includes("3") && msg2.includes("https://dnonecdc.kclgroup.vn"));

    // Test 3: HTTP 401 & 400
    console.log("[Test 3] Kiểm tra phản hồi 401 và 400...");
    const r401 = await processNhacKyWebhook(makeMockRequest(basePayload, { "X-Api-Key": "wrong_key" }));
    assert.equal(r401.status, 401);

    const r400 = await processNhacKyWebhook(makeMockRequest({ event: "nhac_ky" }, { "X-Api-Key": apiKey }));
    assert.equal(r400.status, 400);

    // Test 4: 422 khi chưa ánh xạ được user_code (kể cả khi ten trùng nhân viên thật / noi_dung có tên thật)
    console.log("[Test 4] Kiểm tra trả 422 khi không ánh xạ được đích nhận...");
    const unmappedProd = structuredClone(basePayload);
    unmappedProd.recipient = { user_code: "UNMAPPED_" + suffix, ten: "Hồ Công Lượng", zalo_user_id: "4463357893270406831" };
    unmappedProd.noi_dung = "Nhắc Hồ Công Lượng ký 3 phiếu tại https://dnonecdc.kclgroup.vn";
    const r422Prod = await processNhacKyWebhook(makeMockRequest(unmappedProd, { "X-Api-Key": apiKey }));
    assert.equal(r422Prod.status, 422, "is_test=false với user_code chưa ánh xạ PHẢI trả 422 (không tự suy từ ten/noi_dung/zalo_user_id)");

    const unmappedTest = structuredClone(basePayload);
    unmappedTest.is_test = true;
    unmappedTest.recipient = { user_code: null, ten: "Bác sĩ thử nghiệm", zalo_user_id: "ZALO_ID_GIA_MINH_HOA" };
    const r422Test = await processNhacKyWebhook(makeMockRequest(unmappedTest, { "X-Api-Key": apiKey }));
    assert.equal(r422Test.status, 422, "is_test=true với zalo_user_id giả chữ PHẢI trả 422");

    // Test 5: Tạo ánh xạ StaffZaloLink.userCode tạm & gửi 3 request ĐỒNG THỜI (is_test=false)
    console.log("[Test 5] Kiểm tra is_test=false ánh xạ user_code & chống trùng đồng thời (202/200 duplicate)...");
    await prisma.staffZaloLink.create({
      data: {
        userCode: tempUserCode,
        staffNameRaw: "Bác sĩ Thử Nghiệm Tự Động",
        staffName: "bac si thu nghiem tu dong",
        zaloUserId: fakeStaffZaloId,
        department: "Kế hoạch - Nghiệp vụ",
      },
    });

    // Thử gọi với user_code chữ thường để kiểm tra đối chiếu case-insensitive
    const prodPayloadLower = structuredClone(basePayload);
    prodPayloadLower.recipient.user_code = tempUserCode.toLowerCase();

    const bgTasks = [];
    const schedule = (fn) => bgTasks.push(fn());

    const [p1, p2, p3] = await Promise.all([
      processNhacKyWebhook(makeMockRequest(prodPayloadLower, { "X-Api-Key": apiKey }), { schedule }),
      processNhacKyWebhook(makeMockRequest(prodPayloadLower, { "X-Api-Key": apiKey }), { schedule }),
      processNhacKyWebhook(makeMockRequest(prodPayloadLower, { "X-Api-Key": apiKey }), { schedule }),
    ]);

    assert.deepEqual([p1.status, p2.status, p3.status].sort(), [200, 200, 202]);
    const bodies = await Promise.all([p1.json(), p2.json(), p3.json()]);
    assert.equal(bodies.filter((b) => b.status === "accepted" && b.tracking_id === tidProd).length, 1);
    assert.equal(bodies.filter((b) => b.status === "duplicate" && b.tracking_id === tidProd).length, 2);

    await Promise.all(bgTasks);

    const savedProd = await prisma.signReminderNotification.findUnique({ where: { trackingId: tidProd } });
    assert.ok(savedProd);
    assert.equal(savedProd.targetZaloUserId, fakeStaffZaloId);
    assert.equal(savedProd.isTest, false);
    assert.equal(savedProd.totalDocs, 3);
    assert.equal(savedProd.duplicateCount, 2);

    // Test 6: Kiểm tra is_test=true (user_code=null, gửi tới recipient.zalo_user_id thử nghiệm)
    console.log("[Test 6] Kiểm tra is_test=true gửi thẳng tới recipient.zalo_user_id thử nghiệm...");
    const testModePayload = structuredClone(basePayload);
    testModePayload.tracking_id = tidTest;
    testModePayload.is_test = true;
    testModePayload.recipient = {
      user_code: null,
      ten: "Bác sĩ thử nghiệm",
      zalo_user_id: fakeStaffZaloId,
    };

    const bgTest = [];
    const rTest202 = await processNhacKyWebhook(
      makeMockRequest(testModePayload, { "X-Api-Key": apiKey }),
      { schedule: (fn) => bgTest.push(fn()) }
    );
    assert.equal(rTest202.status, 202);
    assert.deepEqual(await rTest202.json(), {
      success: true,
      status: "accepted",
      tracking_id: tidTest,
    });
    await Promise.all(bgTest);

    const savedTest = await prisma.signReminderNotification.findUnique({ where: { trackingId: tidTest } });
    assert.ok(savedTest);
    assert.equal(savedTest.isTest, true);
    assert.equal(savedTest.userCode, null);
    assert.equal(savedTest.targetZaloUserId, fakeStaffZaloId);

    console.log("✅ TẤT CẢ KIỂM THỬ WEBHOOK NHAC_KY ĐÃ ĐẠT 100%!");
  } finally {
    await prisma.signReminderNotification.deleteMany({
      where: { trackingId: { in: [tidProd, tidTest] } },
    }).catch(() => {});
    await prisma.messageLog.deleteMany({
      where: { zaloUserId: fakeStaffZaloId },
    }).catch(() => {});
    await prisma.staffZaloLink.deleteMany({
      where: { zaloUserId: fakeStaffZaloId },
    }).catch(() => {});
  }
}

main()
  .catch((err) => {
    console.error("❌ KIỂM THỬ THẤT BẠI:", err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
