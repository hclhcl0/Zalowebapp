"use client";

import { useState, useEffect, useCallback } from "react";
import { RefreshCw, Search, CheckCircle, AlertTriangle, Clock, ShieldCheck, Copy, Check } from "lucide-react";

const STATUS_META = {
  sent_oa: { label: "Đã gửi Zalo OA", bg: "#dcfce7", color: "#166534" },
  accepted: { label: "Đang xử lý", bg: "#dbeafe", color: "#1e40af" },
  not_linked: { label: "Chưa liên kết Zalo", bg: "#fef9c3", color: "#854d0e" },
  failed_not_followed: { label: "Chưa Follow OA (-201)", bg: "#fee2e2", color: "#991b1b" },
  failed_expired_7d: { label: "Quá 7 ngày (-221)", bg: "#ffedd5", color: "#9a3412" },
  failed_zalo_api: { label: "Lỗi Zalo API", bg: "#fee2e2", color: "#991b1b" },
};

function fmtDateTime(dt) {
  if (!dt) return "—";
  return new Date(dt).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
}

function parseDetailJson(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export default function TestResults() {
  const [activeType, setActiveType] = useState("ket_qua"); // "ket_qua" | "nhac_ky"
  const [items, setItems] = useState([]);
  const [stats, setStats] = useState({
    total: 0,
    sent_oa: 0,
    accepted: 0,
    not_linked: 0,
    failed_not_followed: 0,
    failed_expired_7d: 0,
    failed_zalo_api: 0,
    duplicateTotal: 0,
  });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [copiedId, setCopiedId] = useState(null);

  const loadData = useCallback(async (targetPage = page, targetType = activeType) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        type: targetType,
        page: String(targetPage),
        limit: "20",
        status: statusFilter,
      });
      if (search.trim()) params.set("q", search.trim());
      const res = await fetch(`/api/test-results/notifications?${params.toString()}`);
      const json = await res.json();
      if (res.ok && json.data) {
        setItems(json.data);
        setTotalPages(json.totalPages || 1);
        if (json.stats) setStats(json.stats);
      }
    } catch (err) {
      console.error("Lỗi tải danh sách đối soát:", err);
    } finally {
      setLoading(false);
    }
  }, [page, activeType, statusFilter, search]);

  useEffect(() => {
    loadData(page, activeType);
  }, [page, activeType, statusFilter]);

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    setPage(1);
    loadData(1, activeType);
  };

  const switchType = (nextType) => {
    setActiveType(nextType);
    setPage(1);
    setSearch("");
    setStatusFilter("all");
  };

  const copyTracking = (tid) => {
    navigator.clipboard.writeText(tid);
    setCopiedId(tid);
    setTimeout(() => setCopiedId(null), 1500);
  };

  const failedTotal =
    (stats.not_linked || 0) +
    (stats.failed_not_followed || 0) +
    (stats.failed_expired_7d || 0) +
    (stats.failed_zalo_api || 0);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      {/* Header */}
      <div className="page-header">
        <div>
          <h1 className="page-title">🔬 Đối soát Webhook oneCDC → ZCDC</h1>
          <p className="page-desc">
            Theo dõi trạng thái tiếp nhận <code>tracking_id</code> và kết quả đẩy tin Zalo OA cho cả Kết quả khám bệnh và Nhắc ký hồ sơ.
          </p>
        </div>
        <button className="btn btn-outline" onClick={() => loadData(page, activeType)} disabled={loading}>
          <RefreshCw size={15} className={loading ? "animate-spin" : ""} /> Làm mới
        </button>
      </div>

      {/* Tabs */}
      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
        <button
          type="button"
          className={`btn ${activeType === "ket_qua" ? "btn-primary" : "btn-outline"}`}
          onClick={() => switchType("ket_qua")}
        >
          🔬 Trả kết quả bệnh nhân (thong_bao_ket_qua)
        </button>
        <button
          type="button"
          className={`btn ${activeType === "nhac_ky" ? "btn-primary" : "btn-outline"}`}
          onClick={() => switchType("nhac_ky")}
        >
          📝 Nhắc bác sĩ ký hồ sơ (nhac_ky)
        </button>
      </div>

      {/* Security note */}
      <div
        className="card"
        style={{
          display: "flex",
          alignItems: "center",
          gap: "12px",
          background: "#f0fdf4",
          border: "1px solid #bbf7d0",
          padding: "12px 16px",
          fontSize: "0.84rem",
          color: "#166534",
        }}
      >
        <ShieldCheck size={18} style={{ flexShrink: 0 }} />
        <span>
          <strong>Chế độ bảo mật oneCDC:</strong> Hệ thống chỉ lưu <code>tracking_id</code>, mã đối soát và trạng thái gửi —{" "}
          <strong>tuyệt đối không lưu mã PIN, khóa API hay dữ liệu bệnh án</strong> vào CSDL hoặc nhật ký.
        </span>
      </div>

      {/* KPI Cards */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
          gap: "12px",
        }}
      >
        <div className="card" style={{ padding: "14px 16px" }}>
          <div style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>Tổng yêu cầu đã nhận</div>
          <div style={{ fontSize: "1.5rem", fontWeight: 800, marginTop: "4px" }}>{stats.total}</div>
        </div>
        <div className="card" style={{ padding: "14px 16px" }}>
          <div style={{ fontSize: "0.78rem", color: "#166534", display: "flex", alignItems: "center", gap: 4 }}>
            <CheckCircle size={13} /> Đã gửi Zalo OA
          </div>
          <div style={{ fontSize: "1.5rem", fontWeight: 800, color: "#166534", marginTop: "4px" }}>
            {stats.sent_oa}
          </div>
        </div>
        <div className="card" style={{ padding: "14px 16px" }}>
          <div style={{ fontSize: "0.78rem", color: "#991b1b", display: "flex", alignItems: "center", gap: 4 }}>
            <AlertTriangle size={13} /> Chưa gửi được OA
          </div>
          <div style={{ fontSize: "1.5rem", fontWeight: 800, color: "#991b1b", marginTop: "4px" }}>
            {failedTotal}
          </div>
        </div>
        <div className="card" style={{ padding: "14px 16px" }}>
          <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 4 }}>
            <Clock size={13} /> Lượt chặn trùng tracking_id
          </div>
          <div style={{ fontSize: "1.5rem", fontWeight: 800, marginTop: "4px" }}>{stats.duplicateTotal}</div>
        </div>
      </div>

      {/* Filters */}
      <div className="card" style={{ padding: "14px 16px" }}>
        <form onSubmit={handleSearchSubmit} style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center" }}>
          <div style={{ position: "relative", flex: "1 1 260px" }}>
            <Search size={15} style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-muted)" }} />
            <input
              type="text"
              className="form-input"
              placeholder={
                activeType === "ket_qua"
                  ? "Tìm theo tracking_id, số tiếp nhận (TN-...), họ tên hoặc SĐT..."
                  : "Tìm theo tracking_id, SĐT, user_code, tên bác sĩ hoặc Zalo ID..."
              }
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ paddingLeft: "32px" }}
            />
          </div>
          <select
            className="form-input"
            value={statusFilter}
            onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
            style={{ width: "auto", minWidth: "210px" }}
          >
            <option value="all">Tất cả trạng thái</option>
            <option value="sent_oa">✅ Đã gửi Zalo OA</option>
            {activeType === "ket_qua" && <option value="not_linked">⚠️ Chưa liên kết Zalo</option>}
            <option value="failed_not_followed">❌ Chưa Follow OA (-201)</option>
            <option value="failed_expired_7d">⏳ Quá 7 ngày tương tác (-221)</option>
            <option value="failed_zalo_api">❌ Lỗi Zalo API khác</option>
            <option value="accepted">🔄 Đang xử lý</option>
          </select>
          <button type="submit" className="btn btn-primary">Tìm kiếm</button>
        </form>
      </div>

      {/* Table */}
      <div className="card" style={{ padding: 0, overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.84rem" }}>
          <thead>
            <tr style={{ background: "var(--bg)", borderBottom: "1px solid var(--border)", textAlign: "left" }}>
              <th style={{ padding: "12px 14px" }}>Thời gian nhận</th>
              <th style={{ padding: "12px 14px" }}>Tracking ID</th>
              {activeType === "ket_qua" ? (
                <>
                  <th style={{ padding: "12px 14px" }}>Lượt khám / Số tiếp nhận</th>
                  <th style={{ padding: "12px 14px" }}>Bệnh nhân</th>
                  <th style={{ padding: "12px 14px" }}>Hạn PIN</th>
                </>
              ) : (
                <>
                  <th style={{ padding: "12px 14px" }}>Nhân viên / user_code</th>
                  <th style={{ padding: "12px 14px" }}>Phiếu chờ ký</th>
                  <th style={{ padding: "12px 14px" }}>Ngày nhắc</th>
                </>
              )}
              <th style={{ padding: "12px 14px" }}>Trạng thái gửi</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={6} style={{ padding: "32px", textAlign: "center", color: "var(--text-muted)" }}>
                  Đang tải dữ liệu đối soát...
                </td>
              </tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={6} style={{ padding: "32px", textAlign: "center", color: "var(--text-muted)" }}>
                  Chưa có dữ liệu đối soát cho sự kiện này.
                </td>
              </tr>
            ) : (
              items.map((item) => {
                const meta = STATUS_META[item.deliveryStatus] || STATUS_META.failed_zalo_api;
                const chiTiet = activeType === "nhac_ky" ? parseDetailJson(item.detailJson) : null;
                return (
                  <tr key={item.id} style={{ borderBottom: "1px solid var(--border)" }}>
                    <td style={{ padding: "10px 14px", whiteSpace: "nowrap", color: "var(--text-muted)" }}>
                      <div>{fmtDateTime(item.createdAt)}</div>
                      {item.duplicateCount > 0 && (
                        <div style={{ fontSize: "0.72rem", color: "#9a3412" }}>
                          +{item.duplicateCount} lần chặn trùng
                        </div>
                      )}
                    </td>
                    <td style={{ padding: "10px 14px", fontFamily: "monospace", fontSize: "0.76rem" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <span title={item.trackingId}>
                          {item.trackingId.length > 18
                            ? `${item.trackingId.slice(0, 10)}...${item.trackingId.slice(-6)}`
                            : item.trackingId}
                        </span>
                        <button
                          type="button"
                          onClick={() => copyTracking(item.trackingId)}
                          className="btn btn-ghost btn-sm"
                          style={{ padding: "2px 4px" }}
                          title="Sao chép tracking_id đầy đủ"
                        >
                          {copiedId === item.trackingId ? <Check size={12} color="#166534" /> : <Copy size={12} />}
                        </button>
                      </div>
                    </td>

                    {activeType === "ket_qua" ? (
                      <>
                        <td style={{ padding: "10px 14px" }}>
                          <div style={{ fontWeight: 600 }}>{item.admissionCode}</div>
                          <div style={{ fontSize: "0.74rem", color: "var(--text-muted)" }}>
                            ID: {item.visitId} · Khám: {item.visitDate}
                          </div>
                        </td>
                        <td style={{ padding: "10px 14px" }}>
                          <div style={{ fontWeight: 600 }}>{item.recipientName}</div>
                          <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>{item.recipientPhone}</div>
                        </td>
                        <td style={{ padding: "10px 14px", whiteSpace: "nowrap", fontSize: "0.78rem", color: "var(--text-muted)" }}>
                          {fmtDateTime(item.pinExpiresAt)}
                        </td>
                      </>
                    ) : (
                      <>
                        <td style={{ padding: "10px 14px" }}>
                          <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span>{item.recipientName}</span>
                            {item.isTest && (
                              <span style={{ fontSize: "0.68rem", padding: "1px 6px", borderRadius: 6, background: "#fef3c7", color: "#92400e" }}>
                                TEST
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: "0.74rem", color: "var(--text-muted)", fontFamily: "monospace" }}>
                            {[
                              item.recipientPhone && `SĐT: ${item.recipientPhone}`,
                              item.userCode && `user_code: ${item.userCode}`,
                              !item.recipientPhone && !item.userCode && `Zalo ID: ${item.targetZaloUserId}`,
                            ].filter(Boolean).join(" · ")}
                          </div>
                        </td>
                        <td style={{ padding: "10px 14px" }}>
                          <div style={{ fontWeight: 600 }}>{item.totalDocs} phiếu</div>
                          {chiTiet && (
                            <div style={{ fontSize: "0.73rem", color: "var(--text-muted)" }}>
                              {Object.entries(chiTiet).map(([k, v]) => `${k}: ${v}`).join(" · ")}
                            </div>
                          )}
                        </td>
                        <td style={{ padding: "10px 14px", whiteSpace: "nowrap", fontSize: "0.78rem", color: "var(--text-muted)" }}>
                          {item.remindDate}
                        </td>
                      </>
                    )}

                    <td style={{ padding: "10px 14px" }}>
                      <span
                        style={{
                          display: "inline-block",
                          padding: "3px 10px",
                          borderRadius: 99,
                          fontSize: "0.75rem",
                          fontWeight: 600,
                          background: meta.bg,
                          color: meta.color,
                        }}
                      >
                        {meta.label}
                      </span>
                      {item.zaloErrorMsg && item.deliveryStatus !== "sent_oa" && (
                        <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: "3px" }}>
                          {item.zaloErrorMsg}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", alignItems: "center" }}>
          <button className="btn btn-outline btn-sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            Trang trước
          </button>
          <span style={{ fontSize: "0.82rem", color: "var(--text-muted)" }}>
            Trang {page}/{totalPages}
          </span>
          <button className="btn btn-outline btn-sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
            Trang sau
          </button>
        </div>
      )}
    </div>
  );
}
