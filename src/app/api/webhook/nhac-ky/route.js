/**
 * API Webhook: Nhắc hoàn tất ký phiếu trên OneCDC (event = nhac_ky)
 * POST /api/webhook/nhac-ky
 * Headers: X-Api-Key: <khóa webhook hiện có>, Content-Type: application/json; charset=utf-8
 */
import { NextResponse, after } from "next/server";
import { processNhacKyWebhook } from "@/lib/nhacKyWebhook";

export const dynamic = "force-dynamic";

export async function POST(request) {
  return processNhacKyWebhook(request, { schedule: after });
}

export async function GET() {
  return NextResponse.json({
    service: "CDC Đà Nẵng - Webhook Nhắc ký hồ sơ (oneCDC -> ZCDC)",
    event: "nhac_ky",
    status: "active",
    method: "POST",
    auth: {
      type: "Header",
      header_name: "X-Api-Key",
    },
    timestamp: new Date().toISOString(),
  });
}
