# Máy chủ CHÀO · XONG · CHỦ ĐỘNG bản 2 (viết lại 19/12/2026)
Thay cho pqg-may-chu.zip (bản 1, không còn mã nguồn). Node 22 + pg, chạy trên Vibe Host (dự án phuquygia-dieuhanh).
- Dữ liệu ở các bảng pqg2_items / pqg2_meta / pqg2_sessions / pqg2_info trong CSDL pqg-dulieu. Không đụng bảng của bản 1.
- Lần chạy đầu: nếu chưa nạp, đọc du-lieu-dau.json (tệp sao lưu PQG_sao_luu_*.json) đặt cạnh server.js. Tệp này KHÔNG để ở đây vì chứa dữ liệu thật.
- public/index.html = bản artifact + <script>window.PQG_MAY_CHU=1</script>.
- Quyền phía máy chủ: PQG-VP-0001 toàn quyền; duocSuaDuLieu sửa Nhân sự/Danh mục/KPI (không cấp quyền ngang mình, không sửa PQG-VP-0001); người khác chỉ đổi PIN của mình và đánh dấu đã giới thiệu người mới.
- Đóng gói: zip gồm server.js package.json package-lock.json public/ du-lieu-dau.json (không gồm node_modules).
