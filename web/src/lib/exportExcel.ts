import * as XLSX from 'xlsx';
import type { EdoDocument } from './types';

// Hujjatlar ro'yxatини Excel (.xlsx) faylга eksport qiladi.
// MUHIM: bu funksiyaga FILTRLANGAN ro'yxat uzatiladi — shu sabab qidiruv/sana
// filtri natijasi ham to'g'ri eksport bo'ladi.
export function exportDocsToExcel(
  docs: EdoDocument[],
  sheetName: string,
  fileName: string,
): void {
  const rows = docs.map((d, i) => ({
    '№': i + 1,
    'Hujjat raqami': d.number ?? '',
    ID: d.docUid ?? '',
    Mavzu: d.subject ?? '',
    'Qisqa ma’lumot': d.shortInfo ?? '',
    Turi: d.type ?? '',
    Holati: d.status ?? '',
    // Bajarilgan hujjatда currentHolder bo'sh bo'ladi — shuning uchun yaratuvchiга qaytamiz.
    Egasi: d.currentHolder?.fullName ?? d.createdBy?.fullName ?? '',
    Yaratilgan: d.createdAt ? new Date(d.createdAt).toLocaleString('ru-RU') : '',
    Yopilgan: d.closedAt ? new Date(d.closedAt).toLocaleString('ru-RU') : '',
  }));

  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [
    { wch: 5 },
    { wch: 18 },
    { wch: 18 },
    { wch: 48 },
    { wch: 30 },
    { wch: 12 },
    { wch: 12 },
    { wch: 24 },
    { wch: 20 },
    { wch: 20 },
  ];
  const wb = XLSX.utils.book_new();
  // Sheet nomi — Excel'da eng ko'pi 31 belgi.
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
  XLSX.writeFile(wb, fileName);
}
