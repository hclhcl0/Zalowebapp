/**
 * API Webhook: Nhắc Bác sĩ ký duyệt hồ sơ (oneCDC -> ZCDC)
 * POST /api/webhook/nhac-bs-ky
 * Header: X-Api-Key: <KHOA>, Content-Type: application/json
 * Event: nhac_bs_ky_ho_so
 */
import { NextResponse } from "next/server";
import { processNhacBsKyWebhook } from "@/lib/ketQuaWebhook";

export const dynamic = "force-dynamic";

export async function POST(request) {
  return processNhacBsKyWebhook(request);
}

export async function GET() {
  return NextResponse.json({
    service: "CDC Đà Nẵng - Webhook Nhắc Bác sĩ Ký hồ sơ (oneCDC -> ZCDC)",
    event: "nhac_bs_ky_ho_so",
    status: "active",
    method: "POST",
    auth: {
      type: "Header",
      header_name: "X-Api-Key",
    },
    timestamp: new Date().toISOString(),
  });
}
