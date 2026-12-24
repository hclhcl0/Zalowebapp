/**
 * API Webhook Tổng Hợp oneCDC -> ZCDC (đích rewrite của /webhook)
 * Hỗ trợ tất cả sự kiện từ phần mềm oneCDC:
 * - thong_bao_ket_qua (Thông báo kết quả khám bệnh kèm PIN + URL cổng oneCDC)
 * - nhac_bs_ky_ho_so  (Nhắc bác sĩ ký duyệt hồ sơ)
 * - chuyen_ke_toan    (Thu phí kiểm dịch: KDV chuyển phiếu sang Kế toán)
 * - ke_toan_tu_choi   (Thu phí kiểm dịch: Kế toán từ chối phiếu)
 */
import { NextResponse, after } from "next/server";
import { processKiemDichWebhook, validateApiKey } from "@/lib/kiemDichWebhook";
import {
  getKetQuaConfiguredKey,
  processKetQuaWebhook,
  processNhacBsKyWebhook,
  validateKetQuaApiKey,
  validateOneCdcHeaderKey,
} from "@/lib/ketQuaWebhook";
import { processNhacKyWebhook } from "@/lib/nhacKyWebhook";

export const dynamic = "force-dynamic";

export async function POST(request) {
  // Kiểm tra X-Api-Key TRƯỚC khi parse payload để đảm bảo fail-fast 401
  const headerAuth = await validateOneCdcHeaderKey(request, ["ketqua", "kiemdich"]);
  const kiemDichAuthFallback = !headerAuth.valid ? await validateApiKey(request) : false;
  if (!headerAuth.valid && !kiemDichAuthFallback) {
    return NextResponse.json({ success: false, error: "unauthorized" }, { status: 401 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: "invalid_payload" }, { status: 400 });
  }

  const event = body?.event;

  if (event === "thong_bao_ket_qua") {
    // Khóa dành riêng cho kết quả khám bệnh phải hợp lệ (không dùng khóa mặc định kiểm dịch để giả mạo)
    const isKetQuaAuthorized = await validateKetQuaApiKey(request);
    if (!isKetQuaAuthorized) {
      return NextResponse.json({ success: false, error: "unauthorized" }, { status: 401 });
    }
    return processKetQuaWebhook(request, {
      schedule: after,
      preParsedBody: body,
      skipAuthCheck: true,
    });
  }

  if (event === "nhac_ky") {
    return processNhacKyWebhook(request, {
      schedule: after,
      preParsedBody: body,
      skipAuthCheck: true,
    });
  }

  if (event === "nhac_bs_ky_ho_so" || event === "nhac_ky_ho_so") {
    return processNhacBsKyWebhook(request, {
      preParsedBody: body,
      skipAuthCheck: true,
    });
  }

  if (event === "chuyen_ke_toan" || event === "ke_toan_tu_choi") {
    return processKiemDichWebhook(request, null, { preParsedBody: body });
  }

  return NextResponse.json({ success: false, error: "invalid_payload" }, { status: 400 });
}

export async function GET() {
  const ketQuaConfigured = Boolean(await getKetQuaConfiguredKey());
  return NextResponse.json({
    service: "CDC Đà Nẵng - Cổng tiếp nhận Webhook từ phần mềm oneCDC",
    status: "active",
    supported_events: [
      "thong_bao_ket_qua",
      "nhac_ky",
      "nhac_bs_ky_ho_so",
      "chuyen_ke_toan",
      "ke_toan_tu_choi",
    ],
    endpoints: {
      unified: "/webhook (hoặc /api/webhook/onecdc)",
      thong_bao_ket_qua: "/api/webhook/ket-qua",
      nhac_ky: "/api/webhook/nhac-ky",
      nhac_bs_ky_ho_so: "/api/webhook/nhac-bs-ky",
      kiem_dich: "/api/webhook/kiem-dich",
    },
    auth: {
      type: "Header",
      header_name: "X-Api-Key",
      ket_qua_key_configured: ketQuaConfigured,
    },
    timestamp: new Date().toISOString(),
  });
}
