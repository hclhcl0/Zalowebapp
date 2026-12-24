/**
 * API: Xóa hoặc Cập nhật liên kết StaffZaloLink theo ID
 * DELETE /api/followers/staff-links/[id]
 * PUT    /api/followers/staff-links/[id]
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

// Chuẩn hóa tên: bỏ dấu, chữ thường, trim khoảng trắng thừa
function normalizeName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s+/g, " ");
}

export async function DELETE(request, { params }) {
  try {
    const resolvedParams = await params;
    const id = parseInt(resolvedParams.id || resolvedParams.params?.id, 10);
    if (!id) return NextResponse.json({ error: "ID không hợp lệ" }, { status: 400 });

    // Lấy thông tin trước khi xóa để reset userType
    const link = await prisma.staffZaloLink.findUnique({ where: { id } });
    if (!link) return NextResponse.json({ error: "Không tìm thấy liên kết" }, { status: 404 });

    await prisma.staffZaloLink.delete({ where: { id } });

    // Reset userType về citizen nếu không còn link nào cho Zalo ID này
    const remaining = await prisma.staffZaloLink.findFirst({ where: { zaloUserId: link.zaloUserId } });
    if (!remaining) {
      await prisma.follower.update({
        where: { zaloUserId: link.zaloUserId },
        data: { userType: "citizen", department: null },
      }).catch(() => {}); // ignore nếu follower đã bị xóa
    }

    return NextResponse.json({ success: true, message: "Đã xóa liên kết" });
  } catch (err) {
    console.error("[Delete StaffLink]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function PUT(request, { params }) {
  try {
    const resolvedParams = await params;
    const id = parseInt(resolvedParams.id || resolvedParams.params?.id, 10);
    if (!id) return NextResponse.json({ error: "ID không hợp lệ" }, { status: 400 });

    const body = await request.json();
    const { staffNameRaw, department, phone, userCode } = body;

    if (!staffNameRaw?.trim()) {
      return NextResponse.json({ error: "Vui lòng nhập họ và tên nhân viên" }, { status: 400 });
    }

    // Lấy thông tin hiện tại
    const currentLink = await prisma.staffZaloLink.findUnique({ where: { id } });
    if (!currentLink) {
      return NextResponse.json({ error: "Không tìm thấy liên kết cần sửa" }, { status: 404 });
    }

    // Kiểm tra trùng mã nhân viên OneCDC (userCode) nếu có nhập
    const normalizedUserCode = typeof userCode === "string" && userCode.trim() ? userCode.trim() : null;
    if (normalizedUserCode) {
      const conflictCode = await prisma.staffZaloLink.findFirst({
        where: {
          id: { not: id },
          userCode: { equals: normalizedUserCode, mode: "insensitive" },
        },
        select: { id: true, staffNameRaw: true, userCode: true },
      });
      if (conflictCode) {
        return NextResponse.json({
          error: `Mã nhân viên "${normalizedUserCode}" đã được gán cho "${conflictCode.staffNameRaw}".`
        }, { status: 409 });
      }
    }

    const staffName = normalizeName(staffNameRaw);

    // Kiểm tra trùng tên với liên kết của người khác (không cần block vì staffName không còn unique)
    // Chỉ cảnh báo nếu cả tên + SĐT đều trùng
    if (staffName !== currentLink.staffName) {
      const cleanPhone = (p) => p ? String(p).replace(/\D/g, "").replace(/^84/, "0") : null;
      const newPhone = cleanPhone(phone);
      const existing = await prisma.staffZaloLink.findMany({ where: { staffName } });
      const samePhoneConflict = existing.find(c => c.id !== id && newPhone && cleanPhone(c.phone) === newPhone);
      if (samePhoneConflict) {
        return NextResponse.json({
          error: `Tên "${staffNameRaw.trim()}" và số điện thoại này đã được sử dụng bởi tài khoản Zalo khác.`
        }, { status: 409 });
      }
    }

    // Cập nhật bảng StaffZaloLink
    const updatedLink = await prisma.staffZaloLink.update({
      where: { id },
      data: {
        ...(userCode !== undefined && { userCode: normalizedUserCode }),
        staffNameRaw: staffNameRaw.trim(),
        staffName,
        department: department || null,
        phone: phone?.trim() || null,
      },
    });

    // Đồng bộ sang bảng Follower
    await prisma.follower.update({
      where: { zaloUserId: currentLink.zaloUserId },
      data: {
        fullName: staffNameRaw.trim(),
        userType: "staff",
        department: department || null,
        phone: phone?.trim() || null,
      },
    }).catch(() => {}); // bỏ qua nếu follower chưa tồn tại

    return NextResponse.json({
      success: true,
      data: updatedLink,
      message: "Cập nhật thông tin nhân viên thành công!"
    });
  } catch (err) {
    console.error("[Update StaffLink]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
