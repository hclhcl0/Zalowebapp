/**
 * API: Theo dõi & Đối soát Webhook từ OneCDC -> ZCDC
 * GET /api/test-results/notifications?type=ket_qua|nhac_ky&q=...&status=...&page=1&limit=20
 * Chỉ trả về metadata đối soát (không chứa PIN hay khóa API).
 */
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

function buildStats(groupedStats, dupSum) {
  const statusCounts = groupedStats.reduce((acc, row) => {
    acc[row.deliveryStatus] = row._count.id;
    return acc;
  }, {});
  const totalAll = Object.values(statusCounts).reduce((sum, n) => sum + n, 0);
  return {
    total: totalAll,
    sent_oa: statusCounts.sent_oa || 0,
    accepted: statusCounts.accepted || 0,
    not_linked: statusCounts.not_linked || 0,
    failed_not_followed: statusCounts.failed_not_followed || 0,
    failed_expired_7d: statusCounts.failed_expired_7d || 0,
    failed_zalo_api: statusCounts.failed_zalo_api || 0,
    duplicateTotal: dupSum || 0,
  };
}

export async function GET(request) {
  const session = await getServerSession(authOptions);
  if (!session) {
    return NextResponse.json({ error: "Vui lòng đăng nhập" }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const type = (searchParams.get("type") || "ket_qua").trim();
    const q = (searchParams.get("q") || "").trim();
    const status = (searchParams.get("status") || "").trim();
    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "20", 10) || 20));
    const skip = (page - 1) * limit;

    if (type === "nhac_ky") {
      const where = {};
      if (status && status !== "all") {
        where.deliveryStatus = status;
      }
      if (q) {
        where.OR = [
          { trackingId: { contains: q, mode: "insensitive" } },
          { userCode: { contains: q, mode: "insensitive" } },
          { recipientName: { contains: q, mode: "insensitive" } },
          { recipientPhone: { contains: q, mode: "insensitive" } },
          { targetZaloUserId: { contains: q, mode: "insensitive" } },
        ];
      }

      const [total, items, groupedStats, dupAgg] = await Promise.all([
        prisma.signReminderNotification.count({ where }),
        prisma.signReminderNotification.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip,
          take: limit,
        }),
        prisma.signReminderNotification.groupBy({
          by: ["deliveryStatus"],
          _count: { id: true },
        }),
        prisma.signReminderNotification.aggregate({
          _sum: { duplicateCount: true },
        }),
      ]);

      return NextResponse.json({
        type: "nhac_ky",
        data: items,
        total,
        page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        stats: buildStats(groupedStats, dupAgg?._sum?.duplicateCount),
      });
    }

    const where = {};
    if (status && status !== "all") {
      where.deliveryStatus = status;
    }
    if (q) {
      where.OR = [
        { trackingId: { contains: q, mode: "insensitive" } },
        { admissionCode: { contains: q, mode: "insensitive" } },
        { recipientName: { contains: q, mode: "insensitive" } },
        { recipientPhone: { contains: q, mode: "insensitive" } },
      ];
    }

    const [total, items, groupedStats, dupAgg] = await Promise.all([
      prisma.resultNotification.count({ where }),
      prisma.resultNotification.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.resultNotification.groupBy({
        by: ["deliveryStatus"],
        _count: { id: true },
      }),
      prisma.resultNotification.aggregate({
        _sum: { duplicateCount: true },
      }),
    ]);

    return NextResponse.json({
      type: "ket_qua",
      data: items,
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      stats: buildStats(groupedStats, dupAgg?._sum?.duplicateCount),
    });
  } catch (err) {
    console.error("[test-results/notifications GET]", err.message);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
