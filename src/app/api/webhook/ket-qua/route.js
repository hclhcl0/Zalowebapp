/**
 * API Webhook: Thông báo kết quả khám bệnh (oneCDC -> ZCDC)
 * POST /api/webhook/ket-qua
 * Header: X-Api-Key: <KHOA>, Content-Type: application/json
 * Event: thong_bao_ket_qua
 */
import { NextResponse, after } from "next/server";
import { processKetQuaWebhook, getKetQuaConfiguredKey } from "@/lib/ketQuaWebhook";

export const dynamic = "force-dynamic";

export async function POST(request) {
  return processKetQuaWebhook(request, { schedule: after });
}

export async function GET() {
  const configuredKey = await getKetQuaConfiguredKey();
  return NextResponse.json({
    service: "CDC Đà Nẵng - Webhook Thông báo Kết quả Khám bệnh (oneCDC -> ZCDC)",
    event: "thong_bao_ket_qua",
    status: configuredKey ? "active" : "needs_api_key",
    auth: {
      type: "Header",
      header_name: "X-Api-Key",
      key_configured: Boolean(configuredKey),
    },
    timestamp: new Date().toISOString(),
  });
}
