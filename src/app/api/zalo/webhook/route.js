/**
 * ZALO WEBHOOK ENDPOINT
 * Route: POST /api/zalo/webhook
 *
 * Nhận sự kiện từ Zalo OA (tin nhắn, follow, unfollow...).
 * Dùng after() của Next.js để xử lý AI trong nền, tránh timeout 5 giây của Zalo.
 *
 * Cấu hình URL tại: https://developers.zalo.me/ → App → OA → Webhook
 */

import { NextResponse, after } from "next/server";
import { prisma } from "@/lib/prisma";
import { sendTextMessage } from "@/lib/zalo";

export const dynamic = "force-dynamic";

// ============================================================
// GET: Xác minh Webhook với Zalo
// ============================================================
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const challenge = searchParams.get("challenge");

  if (challenge) {
    return new NextResponse(challenge, { status: 200 });
  }

  return NextResponse.json({ status: "Zalo AI Webhook is running" });
}

// ============================================================
// POST: Nhận sự kiện từ Zalo
// ============================================================
export async function POST(request) {
  // Đọc body TRƯỚC khi gọi after() (request stream chỉ đọc được 1 lần)
  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    console.warn("[ZALO WEBHOOK] Body không hợp lệ:", e.message);
  }

  const event_name = body.event_name;
  const message = body.message;
  const timestamp = body.timestamp;
  const senderId = body.sender?.id || body.user_id_by_app || body.follower?.id;

  const ignoredEvents = ["user_received_message", "user_seen_message"];

  // Lưu log vào DB (không chặn response)
  after(async () => {
    if (!ignoredEvents.includes(event_name)) {
      try {
        await prisma.messageLog.create({
          data: {
            zaloUserId: senderId || "unknown",
            direction: "inbound",
            type: event_name || "unknown",
            content: message?.text || null,
            rawPayload: JSON.stringify(body),
            receivedAt: timestamp ? new Date(parseInt(timestamp)) : new Date(),
          },
        });
      } catch (dbErr) {
        console.error("[ZALO WEBHOOK DB ERROR]", dbErr.message);
      }
    }

    // Xử lý từng loại sự kiện trong nền
    if (event_name) {
      try {
        switch (event_name) {
          case "user_send_text":
            await handleTextMessage(senderId, message?.text, body.user_id_by_app);
            break;

          case "follow":
            await handleFollow(senderId, body);
            break;

          case "unfollow":
            await handleUnfollow(senderId);
            break;

          default:
            console.log(`[ZALO WEBHOOK] Unhandled event: ${event_name}`);
        }
      } catch (procErr) {
        console.error("[ZALO WEBHOOK PROCESS ERROR]", procErr.message);
      }
    }
  });

  // Trả về 200 OK NGAY LẬP TỨC để Zalo không báo lỗi timeout
  return NextResponse.json({ error: 0, status: "received" });
}

// ============================================================
// Xử lý: Tin nhắn văn bản — Chuyển toàn bộ qua Gemini AI
// ============================================================
async function handleTextMessage(userId, text, appUserId) {
  if (!userId || !text) return;
  const trimmedText = text.trim();
  if (!trimmedText) return;

  // Đảm bảo người dùng ĐÃ QUAN TÂM (có trong DB nhờ sự kiện follow hoặc đồng bộ)
  let follower = await prisma.follower.findFirst({
    where: {
      OR: [
        { zaloUserId: userId },
        ...(appUserId ? [{ zaloUserId: appUserId }] : [])
      ]
    },
    orderBy: { userType: 'desc' } // Ưu tiên bản ghi 'staff' nếu có 2 bản ghi
  });

  if (!follower) {
    // Nếu chưa có trong DB, thử lấy profile xem họ đã thực sự quan tâm chưa
    try {
      const { getUserProfile } = await import("@/lib/zalo");
      const profile = await getUserProfile(userId);
      if (profile?.error === 0 && profile?.data) {
        // Đã quan tâm Zalo OA nhưng chưa có trong DB -> Tự động tạo lại
        follower = await prisma.follower.create({
          data: {
            zaloUserId: userId,
            displayName: profile.data.display_name || "Người dùng Zalo",
            avatarUrl: profile.data.avatar || null,
            userType: "citizen",
            followedAt: new Date()
          }
        });
      } else {
        // Nếu thực sự chưa quan tâm, từ chối và yêu cầu quan tâm
        const replyMsg = "Chào bạn, để sử dụng tính năng Trợ lý AI y tế và nhận các thông báo sức khỏe từ CDC Đà Nẵng, vui lòng nhấn nút QUAN TÂM trang Zalo OA nhé!";
        const { sendTextMessage } = await import("@/lib/zalo");
        await sendTextMessage(userId, replyMsg);
        return;
      }
    } catch (e) {
      console.error("[ZALO WEBHOOK] Lỗi kiểm tra profile:", e.message);
      return;
    }
  }

  // Cập nhật profile Zalo mới nhất cho người đã quan tâm & TỰ ĐỘNG CHUYỂN CÁN BỘ nếu trùng Tên Zalo
  try {
    const { getUserProfile } = await import("@/lib/zalo");
    const profile = await getUserProfile(userId);
    if (profile?.data && profile.data.display_name) {
      const newName = profile.data.display_name.trim();
      const lowerName = newName.toLowerCase();

      // Kiềm tra xem Tên Zalo có trùng với Tên Zalo hoặc Tên thật của Cán bộ nào không
      let isStaffMatch = false;
      let matchedStaffInfo = null;

      // 1. Kiểm tra với các bản ghi Follower là staff
      const existingStaffFollower = await prisma.follower.findFirst({
        where: {
          userType: "staff",
          displayName: { mode: "insensitive", equals: newName }
        }
      });

      if (existingStaffFollower) {
        isStaffMatch = true;
        matchedStaffInfo = {
          department: existingStaffFollower.department,
          phone: existingStaffFollower.phone
        };
      } else {
        // 2. Kiểm tra với bảng StaffZaloLink
        const existingStaffLink = await prisma.staffZaloLink.findFirst({
          where: {
            OR: [
              { staffNameRaw: { mode: "insensitive", equals: newName } },
              { staffName: { mode: "insensitive", equals: lowerName } }
            ]
          }
        });
        if (existingStaffLink) {
          isStaffMatch = true;
          matchedStaffInfo = {
            department: existingStaffLink.department,
            phone: existingStaffLink.phone,
            staffNameRaw: existingStaffLink.staffNameRaw
          };
        }
      }

      follower = await prisma.follower.update({
        where: { id: follower.id },
        data: {
          displayName: newName,
          ...(profile.data.avatar && { avatarUrl: profile.data.avatar }),
          ...(isStaffMatch && {
            userType: "staff",
            ...(matchedStaffInfo?.department && { department: matchedStaffInfo.department }),
            ...(matchedStaffInfo?.phone && { phone: matchedStaffInfo.phone })
          })
        }
      });

      // Nếu khớp Tên Zalo Cán bộ -> Tự động gắn ZaloID mới vào StaffZaloLink
      if (isStaffMatch) {
        try {
          await prisma.staffZaloLink.upsert({
            where: { zaloUserId: follower.zaloUserId },
            create: {
              zaloUserId: follower.zaloUserId,
              staffNameRaw: matchedStaffInfo?.staffNameRaw || newName,
              staffName: lowerName,
              department: matchedStaffInfo?.department || null,
              phone: matchedStaffInfo?.phone || null
            },
            update: {
              department: matchedStaffInfo?.department || undefined,
              phone: matchedStaffInfo?.phone || undefined
            }
          });
        } catch (e) {}
      }
    }
  } catch (e) {
    console.error("[ZALO WEBHOOK] Lỗi cập nhật profile:", e.message);
  }

  // Lệnh đặc biệt: Tra cứu kết quả xét nghiệm (KQ <mã>)
  const lowerText = trimmedText.toLowerCase();
  if (lowerText.startsWith("kq ") && trimmedText.split(" ").length >= 2) {
    const code = trimmedText.split(" ")[1];
    await handleTestResultLookup(userId, code);
    return;
  }

  // Lệnh đặc biệt: Đặt lại hội thoại
  if (lowerText === "reset" || lowerText === "bắt đầu lại" || lowerText === "bắt đầu") {
    // Xóa lịch sử hội thoại trong DB để AI không bị ảnh hưởng bởi context cũ
    try {
      await prisma.messageLog.deleteMany({ where: { zaloUserId: userId } });
      console.log(`[RESET] Đã xóa lịch sử hội thoại của ${userId}`);
    } catch (e) {
      console.error("[RESET] Lỗi xóa lịch sử:", e.message);
    }

    // Lấy tên hiển thị ưu tiên: StaffZaloLink > follower.displayName
    let displayName = "bạn";
    try {
      const [follower, staffLink] = await Promise.all([
        prisma.follower.findUnique({ where: { zaloUserId: userId } }),
        prisma.staffZaloLink.findUnique({ where: { zaloUserId: userId } })
      ]);
      if (staffLink?.staffNameRaw) {
        displayName = staffLink.staffNameRaw;
      } else if (follower?.fullName || follower?.displayName) {
        displayName = follower.fullName || follower.displayName;
      }
    } catch (e) {}

    let welcomeMsg = "";
    try {
      const [
        welcomeConfig, staffLinkConfig, patientLinkConfig,
        staffTextConfig, patientTextConfig
      ] = await Promise.all([
        prisma.systemConfig.findUnique({ where: { key: "oa_welcome_msg" } }),
        prisma.systemConfig.findUnique({ where: { key: "oa_register_link_staff" } }),
        prisma.systemConfig.findUnique({ where: { key: "oa_register_link_patient" } }),
        prisma.systemConfig.findUnique({ where: { key: "oa_register_text_staff" } }),
        prisma.systemConfig.findUnique({ where: { key: "oa_register_text_patient" } })
      ]);

      let greetingText = welcomeConfig?.value?.trim() 
        ? welcomeConfig.value 
        : `Trung tâm Kiểm soát bệnh tật (CDC) Đà Nẵng xin chào {displayName}! Cảm ơn anh/chị đã quan tâm.\n\nVui lòng chọn liên kết đăng ký phù hợp để được hỗ trợ tốt nhất:`;
      
      greetingText = greetingText.replace(/{displayName}/g, displayName).replace(/{name}/g, displayName).replace(/{userId}/g, userId).replace(/{uid}/g, userId);

      const staffLinkBase = staffLinkConfig?.value?.trim() || "https://zcdc.ksbtdanang.vn/register";
      const patientLinkBase = patientLinkConfig?.value?.trim() || "https://zcdc.ksbtdanang.vn/patient-register";

      const staffText = staffTextConfig?.value?.trim() || "💼 Dành cho Cán bộ, Nhân viên CDC Đà Nẵng:";
      const patientText = patientTextConfig?.value?.trim() || "🏥 Dành cho Người dân (Nhận kết quả xét nghiệm, lịch tiêm, tư vấn):";

      welcomeMsg = `${greetingText}\n\n` +
        `${staffText}\n🔗 ${staffLinkBase}?uid=${userId}\n\n` +
        `${patientText}\n🔗 ${patientLinkBase}?uid=${userId}`;
    } catch (dbErr) {
      console.error("[ZALO WEBHOOK] Lỗi tạo welcomeMsg (reset):", dbErr.message);
      welcomeMsg = `Xin chào ${displayName}! Vui lòng đăng ký:\n🔗 https://zcdc.ksbtdanang.vn/patient-register?uid=${userId}`;
    }

    await sendTextMessage(userId, welcomeMsg);
    return;
  }

  // Lệnh đặc biệt: Yêu cầu gửi link liên kết Cán bộ / Nhân viên
  const staffKeywords = ["tôi là nhân viên", "toi la nhan vien", "nhân viên cdc", "nhan vien cdc", "đăng ký nhân viên", "dang ky nhan vien"];
  if (staffKeywords.some(kw => lowerText.includes(kw))) {
    const registerLink = `https://zcdc.ksbtdanang.vn/register?uid=${userId}`;
    const replyMsg = `Chào bạn, để Trợ lý AI nhận diện bạn là Cán bộ/Nhân viên của Trung tâm Kiểm soát Bệnh tật TP. Đà Nẵng và cấp quyền tra cứu thông tin nội bộ, vui lòng truy cập đường link dưới đây để liên kết tài khoản:\n\n🔗 ${registerLink}\n\n(Lưu ý: Link này chỉ dành riêng cho tài khoản Zalo của bạn, vui lòng không chia sẻ cho người khác)`;
    await sendTextMessage(userId, replyMsg);
    // Ghi log Outbound
    try {
      await prisma.messageLog.create({
        data: { zaloUserId: userId, direction: "outbound", type: "text", content: replyMsg, rawPayload: JSON.stringify({ source: "staff_register" }), receivedAt: new Date() }
      });
    } catch(e) {}
    return;
  }

  // Lệnh đặc biệt: Xem danh mục chủ đề (Option 1)
  if (["menu", "hd", "hướng dẫn", "chủ đề", "help"].includes(lowerText)) {
    try {
      const follower = await prisma.follower.findUnique({ where: { zaloUserId: userId } });
      const isStaff = follower?.userType === "staff";
      
      let customCat = null;
      if (isStaff) {
        customCat = await prisma.systemConfig.findUnique({ where: { key: "ai_menu_categories_staff" } });
      }
      if (!customCat || !customCat.value || customCat.value.trim().length === 0) {
        customCat = await prisma.systemConfig.findUnique({ where: { key: "ai_menu_categories" } });
      }

      let menuText = "📚 DANH MỤC HỖ TRỢ CỦA AI\n\nBạn có thể đặt câu hỏi về các chủ đề sau:\n";
      
      if (customCat && customCat.value && customCat.value.trim().length > 0) {
        menuText += customCat.value + "\n";
      } else {
        const categories = await prisma.aiKnowledge.findMany({ select: { category: true }, distinct: ['category'] });
        const catList = categories.map(c => c.category).filter(Boolean);
        if (catList.length === 0) {
          menuText += "(Hệ thống đang cập nhật dữ liệu...)\n";
        } else {
          catList.forEach((cat, index) => {
            menuText += `${index + 1}. ${cat}\n`;
          });
        }
      }
      menuText += "\n💡 Bạn chỉ cần nhắn tin (ví dụ: 'Giá vắc xin dại là bao nhiêu?'), AI sẽ lập tức kiểm tra và phản hồi.";
      await sendTextMessage(userId, menuText);
      return;
    } catch (e) {
      console.error("[ZALO WEBHOOK] Lỗi lấy menu chủ đề:", e.message);
    }
  }

  // ============================================================
  // LUỒNG 1: PHÂN LOẠI TIN NHẮN — Yêu cầu file/biểu mẫu → Drive trực tiếp
  // ============================================================
  const isStaff = (await prisma.follower.findUnique({ where: { zaloUserId: userId }, select: { userType: true } }))?.userType === "staff";
  
  const driveKeywords = ["báo cáo", "bao cao", "biểu mẫu", "bieu mau", "mẫu báo cáo", "tải file", "tai file", "tải về", "tai ve", "form", "mẫu", "mau ", "file ", "tải mẫu", "tai mau", "bc tuần", "bc tuan"];
  const isDriveRequest = isStaff && driveKeywords.some(kw => lowerText.includes(kw));
  
  if (isDriveRequest) {
    try {
      const { loadDriveDocuments } = await import("@/lib/gemini");
      const driveFiles = await loadDriveDocuments();
      if (driveFiles.length > 0) {
        // Tìm file khớp nhất với từ khóa người dùng nhắn
        const normalizedQ = lowerText.replace(/[àáạảãâầấậẩẫăằắặẳẵ]/g,"a").replace(/[èéẹẻẽêềếệểễ]/g,"e").replace(/[ìíịỉĩ]/g,"i").replace(/[òóọỏõôồốộổỗơờớợởỡ]/g,"o").replace(/[ùúụủũưừứựửữ]/g,"u").replace(/[ỳýỵỷỹ]/g,"y").replace(/đ/g,"d");
        
        const scored = driveFiles.map(f => {
          const normalizedName = f.name.toLowerCase().replace(/[àáạảãâầấậẩẫăằắặẳẵ]/g,"a").replace(/[èéẹẻẽêềếệểễ]/g,"e").replace(/[ìíịỉĩ]/g,"i").replace(/[òóọỏõôồốộổỗơờớợởỡ]/g,"o").replace(/[ùúụủũưừứựửữ]/g,"u").replace(/[ỳýỵỷỹ]/g,"y").replace(/đ/g,"d");
          const qWords = normalizedQ.split(/\s+/).filter(w => w.length > 1);
          const score = qWords.filter(w => normalizedName.includes(w)).length;
          return { ...f, score };
        }).filter(f => f.score > 0).sort((a, b) => b.score - a.score);

        if (scored.length > 0) {
          const top = scored[0];
          const follower = await prisma.follower.findUnique({ where: { zaloUserId: userId } });
          const name = follower?.fullName || follower?.displayName || "bạn";
          const reply = `Chào ${name}, đây là tài liệu "${top.name}" mà bạn yêu cầu:\n\nTên tài liệu: ${top.name}\nLink truy cập: ${top.link}`;
          await sendTextMessage(userId, reply);
          
          // Ghi log
          try {
            await prisma.messageLog.create({ data: { zaloUserId: userId, direction: "outbound", type: "text", content: reply, rawPayload: JSON.stringify({ source: "drive_direct" }), receivedAt: new Date() } });
          } catch(e) {}
          return; // Xử lý xong, không cần gọi AI
        }

        // Nếu không tìm thấy file khớp → hiện toàn bộ danh sách
        if (scored.length === 0 && lowerText.includes("biểu mẫu") || lowerText.includes("danh sách")) {
          let list = "📂 Danh sách tài liệu/biểu mẫu hiện có:\n\n";
          driveFiles.forEach((f, i) => { list += `${i + 1}. ${f.name}\n   Link: ${f.link}\n`; });
          await sendTextMessage(userId, list);
          try {
            await prisma.messageLog.create({ data: { zaloUserId: userId, direction: "outbound", type: "text", content: list, rawPayload: JSON.stringify({ source: "drive_list" }), receivedAt: new Date() } });
          } catch(e) {}
          return;
        }
      }
    } catch (e) {
      console.error("[Drive Fast Search] Lỗi:", e.message);
      // Nếu Drive lỗi → fallthrough xuống AI xử lý bình thường
    }
  }

  // ============================================================
  // LUỒNG 2: Tất cả tin nhắn còn lại → Xử lý bằng AI
  // ============================================================
  try {
    // Kiểm tra giới hạn câu hỏi AI trong ngày
    const limitConfig = await prisma.systemConfig.findUnique({ where: { key: "ai_daily_limit" } });
    if (limitConfig && limitConfig.value) {
      const dailyLimit = parseInt(limitConfig.value, 10);
      if (!isNaN(dailyLimit) && dailyLimit > 0) {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const count = await prisma.messageLog.count({
          where: {
            zaloUserId: userId,
            direction: "inbound",
            receivedAt: { gte: startOfDay },
          },
        });

        if (count > dailyLimit) {
          const rejectMsg = `Bạn đã hết lượt hỏi đáp AI miễn phí trong hôm nay (giới hạn ${dailyLimit} câu/ngày). Vui lòng liên hệ Hotline 1900988975 hoặc quay lại vào ngày mai để tiếp tục nhé!`;
          await sendTextMessage(userId, rejectMsg);
          
          // Ghi log câu trả lời từ chối
          try {
            await prisma.messageLog.create({
              data: {
                zaloUserId: userId, direction: "outbound", type: "text", content: rejectMsg, rawPayload: JSON.stringify({ source: "system_quota" }), receivedAt: new Date()
              }
            });
          } catch(e) {}
          return;
        }
      }
    }

    console.log(`[AI] Xử lý câu hỏi từ ${userId}: "${trimmedText.substring(0, 100)}"`);
    const { askAI } = await import("@/lib/gemini");
    let aiReply = await askAI(userId, trimmedText, appUserId);

    // BỘ LỌC BẢO VỆ ĐƯỜNG LINK: Loại bỏ triệt để localhost, tự động nâng cấp sang HTTPS để đảm bảo link bấm được trên Zalo
    if (typeof aiReply === "string") {
      aiReply = aiReply
        .replace(/https?:\/\/localhost(:\d+)?/gi, "https://media.ksbtdanang.vn")
        .replace(/https?:\/\/127\.0\.0\.1(:\d+)?/gi, "https://media.ksbtdanang.vn")
        .replace(/http:\/\/media\.ksbtdanang\.vn/gi, "https://media.ksbtdanang.vn");
    }

    // ============================================================
    // ĐIỀU PHỐI CÂU HỎI & CẢNH BÁO CÁN BỘ (LỰA CHỌN A)
    // Nếu AI không trả lời được / cần bác sĩ can thiệp / tình huống khẩn cấp:
    // Chuyển câu hỏi cho Cán bộ phụ trách qua Zalo và gửi tin trấn an người dân.
    // ============================================================
    const { detectUnresolvedQuery, createInquiryAndNotifyStaff, classifyInquiryTopic } = await import("@/lib/inquiryService.mjs");
    const unresolvedCheck = detectUnresolvedQuery(trimmedText, aiReply);
    const isStaffUser = follower?.userType === "staff";
    const rawCitizenName = follower?.fullName || follower?.displayName || "Người dân";
    const citizenName = isStaffUser ? `${rawCitizenName} (Cán bộ test)` : rawCitizenName;

    if (unresolvedCheck.isUnresolved) {
      console.log(`[InquiryEscalation] Phát hiện câu hỏi chưa giải quyết (${unresolvedCheck.reason}): "${trimmedText.substring(0, 80)}"`);
      const result = await createInquiryAndNotifyStaff({
        zaloUserId: userId,
        citizenName,
        question: trimmedText,
        aiDraftReply: aiReply,
        reason: unresolvedCheck.reason,
      });

      if (result?.holdingReply) {
        await sendTextMessage(userId, result.holdingReply);
        console.log(`[InquiryEscalation] Đã gửi thông báo tiếp nhận (Lựa chọn A) cho ${userId}`);

        try {
          await prisma.messageLog.create({
            data: {
              zaloUserId: userId,
              direction: "outbound",
              type: "text",
              content: result.holdingReply,
              rawPayload: JSON.stringify({
                source: "inquiry_escalation",
                ticketId: result.inquiry?.id,
                reason: unresolvedCheck.reason,
                topic: result.topicLabel,
              }),
              receivedAt: new Date(),
            },
          });
        } catch (dbErr) {
          console.error("[ZALO WEBHOOK DB ERROR - ESCALATION]", dbErr.message);
        }
        return; // Hoàn tất luồng chuyển tiếp
      }
    }

    // Gửi câu trả lời bình thường nếu AI giải đáp thành công
    await sendTextMessage(userId, aiReply);
    console.log(`[Gemini] Đã trả lời ${userId} (${aiReply.length} ký tự)`);

    // Lưu thống kê câu hỏi đã được AI giải đáp để tính tỷ lệ tự động & theo dõi trên Dashboard
    try {
      const topic = await classifyInquiryTopic(trimmedText);
      await prisma.citizenInquiry.create({
        data: {
          zaloUserId: userId,
          citizenName,
          question: trimmedText,
          topic: topic.topicCode,
          topicLabel: topic.topicLabel,
          status: "ai_resolved",
          aiDraftReply: aiReply,
          assignedDept: topic.department,
        },
      });
    } catch (e) {
      console.error("[Inquiry Log Error]", e.message);
    }
    
    // Ghi log câu trả lời của AI vào DB để giữ ngữ cảnh (history) cho các câu hỏi sau
    try {
      await prisma.messageLog.create({
        data: {
          zaloUserId: userId,
          direction: "outbound",
          type: "text",
          content: aiReply,
          rawPayload: JSON.stringify({ source: "ai" }),
          receivedAt: new Date(),
        },
      });
    } catch (dbErr) {
      console.error("[ZALO WEBHOOK DB ERROR - OUTBOUND]", dbErr.message);
    }
  } catch (err) {
    console.error("[AI] Lỗi khi gọi nhà cung cấp AI:", err.message);
    // Khi AI gặp lỗi hệ thống, tự động kích hoạt Lựa chọn A để tiếp nhận câu hỏi và thông báo cán bộ
    try {
      const { createInquiryAndNotifyStaff } = await import("@/lib/inquiryService.mjs");
      const citizenName = follower?.fullName || follower?.displayName || "Người dân";
      const result = await createInquiryAndNotifyStaff({
        zaloUserId: userId,
        citizenName,
        question: trimmedText,
        aiDraftReply: null,
        reason: "system_error",
      });
      if (result?.holdingReply) {
        await sendTextMessage(userId, result.holdingReply);
        return;
      }
    } catch (inqErr) {
      console.error("[InquiryService Fallback Error]", inqErr.message);
    }

    // Fallback thân thiện cuối cùng
    let hotline = "1900988975";
    try {
      const dbConfig = await prisma.systemConfig.findUnique({ where: { key: "hotline_main" } });
      if (dbConfig?.value) hotline = dbConfig.value;
    } catch(e) {}
    await sendTextMessage(
      userId,
      `Xin lỗi, hệ thống AI đang tạm thời bận. Câu hỏi của bạn đã được ghi nhận. Bạn vui lòng liên hệ trực tiếp CDC Đà Nẵng qua hotline ${hotline} để được hỗ trợ nhanh nhất.`
    );
  }
}

// ============================================================
// Xử lý: Người dùng mới theo dõi OA — Gửi tin chào mừng
// ============================================================
async function handleFollow(userId, data) {
  let displayName = data.follower?.display_name || "Người dùng Zalo";
  let avatarUrl = data.follower?.avatar || null;

  try {
    const { getUserProfile } = await import("@/lib/zalo");
    const profile = await getUserProfile(userId);
    if (profile?.data) {
      displayName = profile.data.display_name || displayName;
      avatarUrl = profile.data.avatar || avatarUrl;
    }
  } catch (err) {
    console.error("[ZALO WEBHOOK] Lỗi lấy profile follow:", err.message);
  }

  // Lưu hoặc cập nhật follower vào DB
  await prisma.follower.upsert({
    where: { zaloUserId: userId },
    update: { displayName, ...(avatarUrl && { avatarUrl }) },
    create: { zaloUserId: userId, displayName, avatarUrl },
  });

  // Gửi tin chào mừng (Tự động lấy cấu hình từ DB nếu có)
  let welcomeMsg = "";
  try {
    const [
      welcomeConfig, staffLinkConfig, patientLinkConfig,
      staffTextConfig, patientTextConfig
    ] = await Promise.all([
      prisma.systemConfig.findUnique({ where: { key: "oa_welcome_msg" } }),
      prisma.systemConfig.findUnique({ where: { key: "oa_register_link_staff" } }),
      prisma.systemConfig.findUnique({ where: { key: "oa_register_link_patient" } }),
      prisma.systemConfig.findUnique({ where: { key: "oa_register_text_staff" } }),
      prisma.systemConfig.findUnique({ where: { key: "oa_register_text_patient" } })
    ]);

    let greetingText = welcomeConfig?.value?.trim() 
      ? welcomeConfig.value 
      : `Trung tâm Kiểm soát bệnh tật (CDC) Đà Nẵng xin chào {displayName}! Cảm ơn anh/chị đã quan tâm.\n\nVui lòng chọn liên kết đăng ký phù hợp để được hỗ trợ tốt nhất:`;
      
    greetingText = greetingText.replace(/{displayName}/g, displayName).replace(/{name}/g, displayName).replace(/{userId}/g, userId).replace(/{uid}/g, userId);

    const staffLinkBase = staffLinkConfig?.value?.trim() || "https://zcdc.ksbtdanang.vn/register";
    const patientLinkBase = patientLinkConfig?.value?.trim() || "https://zcdc.ksbtdanang.vn/patient-register";

    const staffText = staffTextConfig?.value?.trim() || "💼 Dành cho Cán bộ, Nhân viên CDC Đà Nẵng:";
    const patientText = patientTextConfig?.value?.trim() || "🏥 Dành cho Người dân (Nhận kết quả xét nghiệm, lịch tiêm, tư vấn):";

    welcomeMsg = `${greetingText}\n\n` +
      `${staffText}\n🔗 ${staffLinkBase}?uid=${userId}\n\n` +
      `${patientText}\n🔗 ${patientLinkBase}?uid=${userId}`;
  } catch (dbErr) {
    console.error("[ZALO WEBHOOK] Lỗi tạo oa_welcome_msg:", dbErr.message);
    welcomeMsg = `Xin chào ${displayName}! Vui lòng đăng ký:\n🔗 https://zcdc.ksbtdanang.vn/patient-register?uid=${userId}`;
  }

  await sendTextMessage(userId, welcomeMsg);
}

// ============================================================
// Xử lý: Người dùng bỏ theo dõi OA
// ============================================================
async function handleUnfollow(userId) {
  try {
    const follower = await prisma.follower.findUnique({ where: { zaloUserId: userId } });
    
    if (follower) {
      // 1. Xóa liên kết nhân viên (nếu có)
      const link = await prisma.staffZaloLink.findUnique({ where: { zaloUserId: userId } });
      if (link) {
        await prisma.staffZaloLink.delete({ where: { zaloUserId: userId } });
        console.log(`[WEBHOOK] Xóa liên kết nhân viên: ${link.staffNameRaw} (${userId})`);
      }

      // 2. Gỡ liên kết (set null) trong Appointment và TestResult để tránh lỗi Foreign Key
      // (Không xóa lịch sử y tế của bệnh nhân)
      await prisma.appointment.updateMany({
        where: { followerId: follower.id },
        data: { followerId: null }
      });
      await prisma.testResult.updateMany({
        where: { followerId: follower.id },
        data: { followerId: null }
      });

      // 3. Xóa lịch sử tin nhắn của người này
      await prisma.messageLog.deleteMany({
        where: { zaloUserId: userId }
      });

      // 4. Xóa Follower khỏi CSDL (các bảng có onDelete: Cascade như MiniAppSession sẽ tự động bị xóa)
      await prisma.follower.delete({
        where: { zaloUserId: userId }
      });
    }

    // Xóa lịch sử hội thoại AI trong bộ nhớ đệm
    const { clearUserHistory } = await import("@/lib/gemini");
    clearUserHistory(userId);

    console.log(`[WEBHOOK] Unfollow xử lý xong: đã xóa hoàn toàn user ${userId}`);
  } catch (e) {
    console.error(`[WEBHOOK] Lỗi xử lý unfollow ${userId}:`, e.message);
  }
}

// ============================================================
// Xử lý: Tra cứu kết quả xét nghiệm (lệnh KQ <mã>)
// ============================================================
async function handleTestResultLookup(userId, code) {
  if (!code) return;
  const cleanCode = code.trim().toUpperCase();

  const result = await prisma.testResult.findUnique({
    where: { resultCode: cleanCode },
  });

  if (result) {
    await sendTextMessage(
      userId,
      `Kết quả xét nghiệm - Mã: ${result.resultCode}\n` +
      `Họ tên: ${result.fullName}\n` +
      `Ngày xét nghiệm: ${new Date(result.testedAt).toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}\n` +
      `Kết quả:\n${result.content}`
    );
    return;
  }

  let hotline = "1900988975";
  try {
    const dbConfig = await prisma.systemConfig.findUnique({ where: { key: "hotline_main" } });
    if (dbConfig?.value) hotline = dbConfig.value;
  } catch {}

  // Kiểm tra xem hồ sơ đã được OneCDC gửi thông báo PIN sang ZCDC chưa (không trả PIN cũ)
  const notif = await prisma.resultNotification.findFirst({
    where: { admissionCode: { equals: cleanCode, mode: "insensitive" } },
    orderBy: { createdAt: "desc" },
    select: { admissionCode: true, visitDate: true },
  }).catch(() => null);

  if (notif) {
    await sendTextMessage(
      userId,
      `Hồ sơ ${notif.admissionCode} (ngày khám ${notif.visitDate}) đã được xử lý trả kết quả.\n` +
      `Vì lý do bảo mật thông tin y tế, hệ thống không lưu trữ lại mã PIN.\n` +
      `Vui lòng mở tin nhắn thông báo trước đó để lấy link và mã PIN, hoặc liên hệ quầy trả kết quả / hotline ${hotline} để được cấp lại PIN mới trên cổng OneCDC.`
    );
    return;
  }

  await sendTextMessage(
    userId,
    `Không tìm thấy kết quả với mã "${cleanCode}".\n` +
    `Vui lòng kiểm tra lại mã tra cứu hoặc liên hệ CDC Đà Nẵng: ${hotline}`
  );
}
