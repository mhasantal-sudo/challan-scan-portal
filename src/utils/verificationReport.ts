import type { AppSettings, ChallanRecord, ReportTemplate } from '../types.ts';
import {
  cleanChallanNo,
  getYearMonthKey,
  toBengaliDigits,
  toEnglishDigits,
  toNumericValue,
  toSheetIsoDate,
} from './challan.ts';

export const DEFAULT_VERIFICATION_TEMPLATE_ID = 'TPL-CHALLAN-VERIFICATION';

export type VerificationSlotKey = 'omsTcb' | 'khaddoBandhob' | 'oms';

export interface VerificationIrregularityState {
  hasIrregularity: 'না' | 'হ্যাঁ';
  details: string;
  comment: string;
}

export type VerificationIrregularitiesMap = Record<
  VerificationSlotKey,
  VerificationIrregularityState
>;

export interface VerificationBucketStats {
  key: VerificationSlotKey;
  label: string;
  mainCount: number;
  mainTotalAmount: number;
  verifiedCount: number;
}

export interface VerificationMonthOption {
  monthKey: string; // YYYY-MM
  shortLabel: string; // e.g. অক্টোবর/২৬
  fullLabel: string; // e.g. অক্টোবর ২০২৬
  totalMainCount: number;
}

const BN_MONTH_NAMES = [
  'জানুয়ারি',
  'ফেব্রুয়ারি',
  'মার্চ',
  'এপ্রিল',
  'মে',
  'জুন',
  'জুলাই',
  'আগস্ট',
  'সেপ্টেম্বর',
  'অক্টোবর',
  'নভেম্বর',
  'ডিসেম্বর',
];

export function createDefaultIrregularities(): VerificationIrregularitiesMap {
  return {
    omsTcb: { hasIrregularity: 'না', details: '', comment: '' },
    khaddoBandhob: { hasIrregularity: 'না', details: '', comment: '' },
    oms: { hasIrregularity: 'না', details: '', comment: '' },
  };
}

export function formatBnMonthShortYear(ym: string): string {
  const m = toEnglishDigits(ym).match(/^(\d{4})-(\d{1,2})$/);
  if (!m) return toBengaliDigits(ym);
  const year2 = m[1].slice(2);
  const monthIdx = Number(m[2]) - 1;
  const name = BN_MONTH_NAMES[monthIdx] || m[2];
  return `${name}/${toBengaliDigits(year2)}`;
}

export function formatBnMonthFullYear(ym: string): string {
  const m = toEnglishDigits(ym).match(/^(\d{4})-(\d{1,2})$/);
  if (!m) return toBengaliDigits(ym);
  const monthIdx = Number(m[2]) - 1;
  const name = BN_MONTH_NAMES[monthIdx] || m[2];
  return `${name} ${toBengaliDigits(m[1])}`;
}

export function formatBnSlashDate(dateStr: string): string {
  const raw = toEnglishDigits(dateStr).trim();
  if (!raw) return '';
  const iso = toSheetIsoDate(raw);
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    return toBengaliDigits(`${m[3]}/${m[2]}/${m[1]}`);
  }
  return toBengaliDigits(dateStr);
}

export function formatBnTakaIndian(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '০/-';
  const rounded = Math.round(amount * 100) / 100;
  const hasDecimals = Math.abs(rounded - Math.round(rounded)) > 0.001;
  const formatted = rounded.toLocaleString('en-IN', {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: hasDecimals ? 2 : 0,
  });
  return `${toBengaliDigits(formatted)}/-`;
}

export function extractDistrictFromOfficeTitle(officeTitle: string): string {
  const parts = String(officeTitle || '')
    .split(/[,،]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 2) {
    return parts[parts.length - 1].replace(/।+$/, '').trim() || 'বরিশাল';
  }
  return 'বরিশাল';
}

export function extractUpazilaFromOfficeTitle(officeTitle: string): string {
  const parts = String(officeTitle || '')
    .split(/[,،]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 1) {
    return parts[0].replace(/।+$/, '').trim() || 'উজিরপুর';
  }
  return 'উজিরপুর';
}

export function classifyVerificationBucket(
  category: string | undefined
): VerificationSlotKey | null {
  const norm = String(category || '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!norm) return null;
  // Exclude license / fine / ep categories from these 3 grain distribution verification tables
  if (/লাইসেন্স|license|জরিমানা|অন্যান্য|ইপি/i.test(norm)) {
    return null;
  }
  if (/টিসিবি|tcb/i.test(norm)) {
    return 'omsTcb';
  }
  if (/খাদ্য\s*বান্ধব/i.test(norm)) {
    return 'khaddoBandhob';
  }
  if (/ওএমএস|oms/i.test(norm)) {
    return 'oms';
  }
  return null;
}

export function isMainChallanRecord(r: ChallanRecord): boolean {
  return Boolean(cleanChallanNo(r.challanNo)) || toNumericValue(r.amount) > 0;
}

export function getMainChallanMonthKey(r: ChallanRecord): string {
  return getYearMonthKey(r.challanDate || r.date || '');
}

export function getAvailableVerificationMonths(
  records: ChallanRecord[]
): VerificationMonthOption[] {
  const counts = new Map<string, number>();
  for (const r of records) {
    if (!isMainChallanRecord(r)) continue;
    const ym = getMainChallanMonthKey(r);
    if (!ym) continue;
    counts.set(ym, (counts.get(ym) || 0) + 1);
  }

  const now = new Date();
  const currentYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
    2,
    '0'
  )}`;
  if (!counts.has(currentYm)) {
    counts.set(currentYm, 0);
  }

  return Array.from(counts.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([monthKey, totalMainCount]) => ({
      monthKey,
      shortLabel: formatBnMonthShortYear(monthKey),
      fullLabel: formatBnMonthFullYear(monthKey),
      totalMainCount,
    }));
}

export function computeVerificationReportStats(
  records: ChallanRecord[],
  monthKey: string
): Record<VerificationSlotKey, VerificationBucketStats> {
  const stats: Record<VerificationSlotKey, VerificationBucketStats> = {
    omsTcb: {
      key: 'omsTcb',
      label: 'ওএমএস(টিসিবি)',
      mainCount: 0,
      mainTotalAmount: 0,
      verifiedCount: 0,
    },
    khaddoBandhob: {
      key: 'khaddoBandhob',
      label: 'খাদ্যবান্ধব',
      mainCount: 0,
      mainTotalAmount: 0,
      verifiedCount: 0,
    },
    oms: {
      key: 'oms',
      label: 'ওএমএস',
      mainCount: 0,
      mainTotalAmount: 0,
      verifiedCount: 0,
    },
  };

  if (!monthKey) return stats;

  for (const r of records) {
    if (!isMainChallanRecord(r)) continue;
    if (getMainChallanMonthKey(r) !== monthKey) continue;
    const bucket = classifyVerificationBucket(r.challanCategory);
    if (!bucket) continue;
    const amt = toNumericValue(r.amount);
    stats[bucket].mainCount += 1;
    stats[bucket].verifiedCount += 1;
    stats[bucket].mainTotalAmount += amt;
  }

  return stats;
}

function buildChokTableHtml(prefix: string, khatDisplay: string): string {
  return `<div style="margin-bottom:6px;">
  <div style="text-align:center;font-weight:bold;font-size:14.5px;line-height:1.25;margin-bottom:1px;">${
    prefix === 'ওএমএস_টিসিবি'
      ? 'ছক-ক'
      : prefix === 'খাদ্যবান্ধব'
        ? 'ছক-খ'
        : 'ছক-গ'
  }</div>
  <div style="display:flex;justify-content:space-between;align-items:baseline;font-size:13.5px;line-height:1.28;margin-bottom:1px;">
    <span>মাসের নামঃ {{মাস}}</span>
    <span>খাতের নামঃ ${khatDisplay}</span>
  </div>
  <div style="font-size:13.5px;line-height:1.28;margin-bottom:2px;">স্থাপনার নামঃ {{অফিস_পূর্ণ}}।</div>
  <table style="width:100%;border-collapse:collapse;table-layout:fixed;font-size:13px;">
    <colgroup>
      <col style="width:5.5%;"/>
      <col style="width:9%;"/>
      <col style="width:11.5%;"/>
      <col style="width:13%;"/>
      <col style="width:11.5%;"/>
      <col style="width:16%;"/>
      <col style="width:22%;"/>
      <col style="width:11.5%;"/>
    </colgroup>
    <thead>
      <tr>
        <th style="text-align:center;font-size:13px;padding:2px 2px;line-height:1.2;font-weight:bold;">ক্রঃ<br/>নং</th>
        <th style="text-align:center;font-size:13px;padding:2px 2px;line-height:1.2;font-weight:bold;">জেলার<br/>নাম</th>
        <th style="text-align:center;font-size:13px;padding:2px 2px;line-height:1.2;font-weight:bold;">জমাকৃত<br/>চালানের<br/>সংখ্যা</th>
        <th style="text-align:center;font-size:13px;padding:2px 2px;line-height:1.2;font-weight:bold;">জড়িত টাকার<br/>পরিমাণ</th>
        <th style="text-align:center;font-size:13px;padding:2px 2px;line-height:1.2;font-weight:bold;">যাচাইকৃত<br/>চালানের<br/>সংখ্যা</th>
        <th style="text-align:center;font-size:13px;padding:2px 2px;line-height:1.2;font-weight:bold;">যাচাইকালে কোন অনিয়ম<br/>পাওয়া গেছে কিনা? (হ্যাঁ/না)</th>
        <th style="text-align:center;font-size:13px;padding:2px 2px;line-height:1.2;font-weight:bold;">অনিয়ম পাওয়া গেলে অনিয়মের<br/>বিস্তারিত বর্ণনাসহ গৃহীত ব্যবস্থা</th>
        <th style="text-align:center;font-size:13px;padding:2px 2px;line-height:1.2;font-weight:bold;">মন্তব্য</th>
      </tr>
      <tr>
        <th style="text-align:center;font-size:12.5px;padding:1.5px 2px;line-height:1.15;font-weight:normal;">১</th>
        <th style="text-align:center;font-size:12.5px;padding:1.5px 2px;line-height:1.15;font-weight:normal;">২</th>
        <th style="text-align:center;font-size:12.5px;padding:1.5px 2px;line-height:1.15;font-weight:normal;">৩</th>
        <th style="text-align:center;font-size:12.5px;padding:1.5px 2px;line-height:1.15;font-weight:normal;">৪</th>
        <th style="text-align:center;font-size:12.5px;padding:1.5px 2px;line-height:1.15;font-weight:normal;">৫</th>
        <th style="text-align:center;font-size:12.5px;padding:1.5px 2px;line-height:1.15;font-weight:normal;">৬</th>
        <th style="text-align:center;font-size:12.5px;padding:1.5px 2px;line-height:1.15;font-weight:normal;">৭</th>
        <th style="text-align:center;font-size:12.5px;padding:1.5px 2px;line-height:1.15;font-weight:normal;">৮</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td style="text-align:center;font-size:13px;padding:4.5px 3px;line-height:1.25;">{{${prefix}_ক্রমিক}}</td>
        <td style="text-align:center;font-size:13px;padding:4.5px 3px;line-height:1.25;">{{${prefix}_জেলা}}</td>
        <td style="text-align:center;font-size:13px;padding:4.5px 3px;line-height:1.25;">{{${prefix}_জমাকৃত}}</td>
        <td style="text-align:center;font-size:13px;padding:4.5px 3px;line-height:1.25;">{{${prefix}_টাকা}}</td>
        <td style="text-align:center;font-size:13px;padding:4.5px 3px;line-height:1.25;">{{${prefix}_যাচাইকৃত}}</td>
        <td style="text-align:center;font-size:13px;padding:4.5px 3px;line-height:1.25;">{{${prefix}_অনিয়ম}}</td>
        <td style="text-align:center;font-size:13px;padding:4.5px 3px;line-height:1.25;">{{${prefix}_অনিয়ম_বিবরণ}}</td>
        <td style="text-align:center;font-size:13px;padding:4.5px 3px;line-height:1.25;">{{${prefix}_মন্তব্য}}</td>
      </tr>
    </tbody>
  </table>
</div>`;
}

export const DEFAULT_VERIFICATION_TEMPLATE_HTML = `<div class="verification-report-doc" style="color:#000000;line-height:1.36;width:100%;">
  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
    <div style="width:60px;flex-shrink:0;">{{সরকারি_লোগো}}</div>
    <div style="flex:1;text-align:center;font-weight:bold;">
      <div style="font-size:16px;line-height:1.25;">গণপ্রজাতন্ত্রী বাংলাদেশ সরকার</div>
      <div style="font-size:15px;line-height:1.25;">{{অফিস_উপশিরোনাম}}</div>
      <div style="font-size:15px;line-height:1.25;">{{অফিস_শিরোনাম}} ।</div>
    </div>
    <div style="width:60px;flex-shrink:0;display:flex;justify-content:flex-end;">{{খাদ্য_লোগো}}</div>
  </div>

  <div style="display:flex;justify-content:space-between;align-items:baseline;margin:4px 0 6px 0;font-size:14px;line-height:1.3;">
    <span>স্মারক নং-{{স্মারক}}</span>
    <span>তারিখঃ {{তারিখ}} খ্রি.</span>
  </div>

  <p style="font-size:14px;margin:0 0 5px 0;line-height:1.38;">বিষয়ঃ ওএমএস(টিসিবি), খাদ্যবান্ধব এবং ওএমএস খাতে জমাকৃত চালান যাচাই পূর্বক মাস ভিত্তিক প্রতিবেদন প্রেরণ।</p>

  <p style="font-size:14px;margin:0 0 7px 0;text-indent:26px;text-align:justify;line-height:1.38;">উপর্যুক্ত বিষয়ের আলোকে মহোদয়ের সদয় অবগতি ও কার্যকরী ব্যবস্থা গ্রহণের জন্য জানানো যাচ্ছে যে, {{উপজেলা}} উপজেলার {{মাস}} মাসের ওএমএস(টিসিবি), খাদ্যবান্ধব এবং ওএমএস খাতে জমাকৃত চালান যাচাই পূর্বক নিম্নলিখিত ছকে প্রেরণ করা হলো।</p>

  ${buildChokTableHtml('ওএমএস_টিসিবি', 'ওএমএস(টিসিবি)')}
  ${buildChokTableHtml('খাদ্যবান্ধব', 'খাদ্যবান্ধব')}
  ${buildChokTableHtml('ওএমএস', 'ওএমএস')}

  <div style="display:flex;justify-content:space-between;align-items:flex-end;margin-top:8px;font-size:14px;">
    <div style="line-height:1.35;">
      <div>প্রাপক,</div>
      <div style="padding-left:18px;">{{প্রাপক_লাইন}}</div>
    </div>
    <div>{{স্বাক্ষর}}</div>
  </div>
</div>`;

export function isLegacySmallVerificationTemplate(html?: string): boolean {
  const s = String(html || '');
  if (!s || !hasVerificationPlaceholders(s)) return false;
  return (
    s.includes('padding:10px 3px') &&
    s.includes('font-size:13.5px;line-height:1.3') &&
    s.includes('font-size:11px;padding:10px 3px')
  );
}

export function buildDefaultVerificationTemplate(
  settings?: Partial<AppSettings>
): ReportTemplate {
  return {
    id: DEFAULT_VERIFICATION_TEMPLATE_ID,
    title: 'চালান যাচাই প্রতিবেদন (মাসিক)',
    category: 'যাচাই প্রতিবেদন',
    htmlContent: DEFAULT_VERIFICATION_TEMPLATE_HTML,
    defaultMemoNo: '১৩.০১.০৬৪৪.০০২.১৯.০০১.২২. ৪১২',
    defaultDate: '',
    defaultRecipient: `জেলা খাদ্য নিয়ন্ত্রক\n${extractDistrictFromOfficeTitle(settings?.officeTitle || 'উজিরপুর, বরিশাল')}।`,
    officerName: settings?.officerName || '',
    officerDesignation:
      settings?.officerSignatureText || 'উপজেলা খাদ্য নিয়ন্ত্রক',
    signatureImageDataUrl: settings?.officerSignatureImageDataUrl || '',
    orientation: 'portrait',
    editableFields: {
      allowDate: true,
      allowMemo: true,
      allowRecipient: true,
      allowTableEdit: true,
    },
    updatedAt: new Date().toISOString(),
  };
}

export function hasVerificationPlaceholders(html: string | undefined): boolean {
  if (!html) return false;
  return /\{\{\s*(?:মাস|ওএমএস_টিসিবি_|খাদ্যবান্ধব_|ওএমএস_)/.test(html);
}

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function buildSignatureHtml(
  sigImage: string,
  officerName: string,
  designation: string,
  officeTitle?: string
): string {
  const imgTag = sigImage
    ? `<img src="${sigImage}" alt="স্বাক্ষর" style="height:30px;max-width:135px;object-fit:contain;margin:0 auto 2px auto;display:block;" />`
    : `<div style="height:22px;"></div>`;
  const nameLine = officerName
    ? `<div style="font-weight:bold;font-size:13.5px;line-height:1.25;">${escapeHtml(officerName)}</div>`
    : '';
  const desigLine = designation
    ? `<div style="font-weight:bold;font-size:13.5px;line-height:1.25;">${escapeHtml(designation)}</div>`
    : '';
  const officeLine = officeTitle
    ? `<div style="font-size:12.5px;line-height:1.25;">${escapeHtml(
        officeTitle.replace(/।+$/, '')
      )}।</div>`
    : '';
  return `<div style="display:inline-block;text-align:center;min-width:170px;">${imgTag}<div style="border-top:1px solid #334155;padding-top:2px;">${nameLine}${desigLine}${officeLine}</div></div>`;
}

export function applyReportTemplatePlaceholders(
  rawHtml: string,
  params: {
    dateVal: string;
    memoNo: string;
    recipient: string;
    monthKey: string;
    districtName: string;
    officeTitle: string;
    officeSubtitle: string;
    officerName: string;
    designation: string;
    sigImage: string;
    leftLogoDataUrl?: string;
    rightLogoDataUrl?: string;
    logoSizePx?: number;
    logoFitMode?: 'contain' | 'cover';
    records: ChallanRecord[];
    irregularities: VerificationIrregularitiesMap;
  }
): string {
  const officeSub = (
    params.officeSubtitle || 'উপজেলা খাদ্য নিয়ন্ত্রকের কার্যালয়'
  ).trim();
  const officeTit = (params.officeTitle || 'উজিরপুর, বরিশাল').trim();
  const officeFull = [officeSub, officeTit].filter(Boolean).join(', ');
  const upazila = extractUpazilaFromOfficeTitle(officeTit);
  const district =
    params.districtName.trim() || extractDistrictFromOfficeTitle(officeTit);
  const monthShort = formatBnMonthShortYear(params.monthKey);
  const monthFull = formatBnMonthFullYear(params.monthKey);

  const sigBlock = buildSignatureHtml(
    params.sigImage,
    params.officerName,
    params.designation,
    officeTit
  );

  const logoSize = Math.min(56, Math.max(36, Number(params.logoSizePx) || 52));
  const logoFit = params.logoFitMode === 'cover' ? 'cover' : 'contain';
  const leftLogoSrc = String(params.leftLogoDataUrl || '').trim();
  const rightLogoSrc = String(params.rightLogoDataUrl || '').trim();
  const govLogoHtml = leftLogoSrc
    ? `<img src="${leftLogoSrc}" alt="বাম লোগো" style="width:${logoSize}px;height:${logoSize}px;display:block;object-fit:${logoFit};" />`
    : `<div style="width:${logoSize}px;height:${logoSize}px;"></div>`;
  const foodLogoHtml = rightLogoSrc
    ? `<img src="${rightLogoSrc}" alt="ডান লোগো" style="width:${logoSize}px;height:${logoSize}px;display:block;object-fit:${logoFit};" />`
    : `<div style="width:${logoSize}px;height:${logoSize}px;"></div>`;

  const recipientHtmlLines = escapeHtml(params.recipient || '').replace(
    /\r?\n/g,
    '<br/>'
  );

  let out = rawHtml;
  out = out.replace(/\{\{\s*তারিখ\s*\}\}/g, escapeHtml(params.dateVal || ''));
  out = out.replace(/\{\{\s*স্মারক\s*\}\}/g, escapeHtml(params.memoNo || ''));
  out = out.replace(/\{\{\s*প্রাপক_লাইন\s*\}\}/g, recipientHtmlLines);
  out = out.replace(/\{\{\s*প্রাপক\s*\}\}/g, escapeHtml(params.recipient || ''));
  out = out.replace(/\{\{\s*অফিস_পূর্ণ\s*\}\}/g, escapeHtml(officeFull));
  out = out.replace(/\{\{\s*অফিস_উপশিরোনাম\s*\}\}/g, escapeHtml(officeSub));
  out = out.replace(/\{\{\s*অফিস_শিরোনাম\s*\}\}/g, escapeHtml(officeTit));
  out = out.replace(/\{\{\s*অফিস\s*\}\}/g, escapeHtml(officeFull));
  out = out.replace(/\{\{\s*উপজেলা\s*\}\}/g, escapeHtml(upazila));
  out = out.replace(/\{\{\s*জেলা\s*\}\}/g, escapeHtml(district));
  out = out.replace(/\{\{\s*মাসের_নাম\s*\}\}/g, escapeHtml(monthFull));
  out = out.replace(/\{\{\s*মাস\s*\}\}/g, escapeHtml(monthShort));
  out = out.replace(
    /\{\{\s*কর্মকর্তা\s*\}\}/g,
    escapeHtml(params.officerName || '')
  );
  out = out.replace(
    /\{\{\s*পদবি\s*\}\}/g,
    escapeHtml(params.designation || '')
  );
  out = out.replace(/\{\{\s*(?:সরকারি_লোগো|বাম_লোগো)\s*\}\}/g, govLogoHtml);
  out = out.replace(/\{\{\s*(?:খাদ্য_লোগো|ডান_লোগো)\s*\}\}/g, foodLogoHtml);
  out = out.replace(/\{\{\s*স্বাক্ষর\s*\}\}/g, sigBlock);

  const stats = computeVerificationReportStats(params.records, params.monthKey);

  const bindBucket = (
    prefix: string,
    bucketStats: VerificationBucketStats,
    irr: VerificationIrregularityState
  ) => {
    const hasRecords = bucketStats.mainCount > 0;
    const isYes = irr.hasIrregularity === 'হ্যাঁ';

    const serialVal = hasRecords ? '০১' : '......';
    const districtVal = hasRecords ? district : '......';
    const submittedVal = hasRecords
      ? `${toBengaliDigits(bucketStats.mainCount)} টি`
      : '......';
    const amountVal = hasRecords
      ? formatBnTakaIndian(bucketStats.mainTotalAmount)
      : '......';
    const verifiedVal = hasRecords
      ? `${toBengaliDigits(bucketStats.verifiedCount)} টি`
      : '......';
    const irregularityAnswer = isYes ? 'হ্যাঁ' : hasRecords ? 'না' : '......';
    const irregularityDetail = isYes
      ? irr.details.trim() || 'বিস্তারিত উল্লেখ করা হয়নি'
      : hasRecords
        ? '.........'
        : '......';
    const commentVal = irr.comment.trim()
      ? irr.comment.trim()
      : hasRecords
        ? '.........'
        : '......';

    out = out.replace(
      new RegExp(`\\{\\{\\s*${prefix}_ক্রমিক\\s*\\}\\}`, 'g'),
      escapeHtml(serialVal)
    );
    out = out.replace(
      new RegExp(`\\{\\{\\s*${prefix}_জেলা\\s*\\}\\}`, 'g'),
      escapeHtml(districtVal)
    );
    out = out.replace(
      new RegExp(`\\{\\{\\s*${prefix}_জমাকৃত\\s*\\}\\}`, 'g'),
      escapeHtml(submittedVal)
    );
    out = out.replace(
      new RegExp(`\\{\\{\\s*${prefix}_টাকা\\s*\\}\\}`, 'g'),
      escapeHtml(amountVal)
    );
    out = out.replace(
      new RegExp(`\\{\\{\\s*${prefix}_যাচাইকৃত\\s*\\}\\}`, 'g'),
      escapeHtml(verifiedVal)
    );
    out = out.replace(
      new RegExp(`\\{\\{\\s*${prefix}_অনিয়ম\\s*\\}\\}`, 'g'),
      escapeHtml(irregularityAnswer)
    );
    out = out.replace(
      new RegExp(`\\{\\{\\s*${prefix}_অনিয়ম_বিবরণ\\s*\\}\\}`, 'g'),
      escapeHtml(irregularityDetail).replace(/\r?\n/g, '<br/>')
    );
    out = out.replace(
      new RegExp(`\\{\\{\\s*${prefix}_মন্তব্য\\s*\\}\\}`, 'g'),
      escapeHtml(commentVal)
    );
  };

  bindBucket('ওএমএস_টিসিবি', stats.omsTcb, params.irregularities.omsTcb);
  bindBucket(
    'খাদ্যবান্ধব',
    stats.khaddoBandhob,
    params.irregularities.khaddoBandhob
  );
  bindBucket('ওএমএস', stats.oms, params.irregularities.oms);

  return out;
}

export const VERIFICATION_TEMPLATE_TOKENS = [
  '{{স্মারক}}',
  '{{তারিখ}}',
  '{{মাস}}',
  '{{প্রাপক_লাইন}}',
  '{{উপজেলা}}',
  '{{জেলা}}',
  '{{অফিস_পূর্ণ}}',
  '{{সরকারি_লোগো}}',
  '{{খাদ্য_লোগো}}',
  '{{স্বাক্ষর}}',
  '{{ওএমএস_টিসিবি_জমাকৃত}}',
  '{{ওএমএস_টিসিবি_টাকা}}',
  '{{খাদ্যবান্ধব_জমাকৃত}}',
  '{{খাদ্যবান্ধব_টাকা}}',
  '{{ওএমএস_জমাকৃত}}',
  '{{ওএমএস_টাকা}}',
];

