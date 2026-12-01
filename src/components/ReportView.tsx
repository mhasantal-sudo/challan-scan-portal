import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type TouchEvent,
} from 'react';
import {
  Calendar,
  FileBadge2,
  FileDown,
  FileSpreadsheet,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  Printer,
  RectangleHorizontal,
  RectangleVertical,
  RefreshCw,
  Search,
  Wheat,
} from 'lucide-react';
import type {
  AppSettings,
  ChallanRecord,
  ChallanReportResponse,
  ChallanReportRow,
  KhatConfig,
} from '../types.ts';
import {
  CHALLAN_CATEGORIES,
  DEFAULT_LICENSE_FEES,
  DEFAULT_SETTINGS,
  buildDefaultCommissionTaxComment,
  countChallanBreakdown,
  extractEconomicCodeFromText,
  getActiveFiscalYearConfig,
  getFiscalYearDisplayPeriod,
  getFiscalYearMonthSequence,
  resolveRecordFiscalYear,
  sanitizeRegisterSubRowText,
  showDate,
  splitTaxDepartmentAndExtra,
  stripEconomicCodeText,
  toBengaliDigits,
  toEnglishDigits,
  toNumericValue,
} from '../utils/challan.ts';
import { apiFetch } from '../utils/api.ts';
import { saveBlobFile, triggerPrint } from '../utils/nativeExport.ts';
import {
  downloadNikoshPdf,
  warmPdfExporter,
  type PdfExportProgress,
} from '../utils/pdfExport.ts';
import { A4FitPreview } from './A4FitPreview.tsx';

interface ReportViewProps {
  unions: string[];
  khats?: KhatConfig[];
  settings?: AppSettings;
  recordsCount?: number;
  allRecords?: ChallanRecord[];
  onSyncSheet?: () => Promise<void> | void;
  syncing?: boolean;
}

type RegisterType = 'grain' | 'license';
type PageOrientation = 'portrait' | 'landscape';

function getTodayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
    2,
    '0'
  )}-${String(now.getDate()).padStart(2, '0')}`;
}

function getMonthStartIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
    2,
    '0'
  )}-01`;
}

function getTodayFormatted(): string {
  return getTodayIso();
}

function fmtBnAmount(val: number | undefined): string {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n === 0) return '';
  const hasDecimals = Math.abs(n - Math.round(n)) > 0.001;
  return toBengaliDigits(
    n.toLocaleString('en-US', {
      minimumFractionDigits: hasDecimals ? 2 : 0,
      maximumFractionDigits: 2,
    })
  );
}

function fmtBnQty(val: number | undefined): string {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n === 0) return '';
  return toBengaliDigits(
    n.toLocaleString('en-US', {
      minimumFractionDigits: 3,
      maximumFractionDigits: 3,
    })
  );
}

const BN_MONTHS = [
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
] as const;

function formatBnMonthYear(ym: string): string {
  const m = ym.match(/^(\d{4})-(\d{2})$/);
  if (!m) return ym || 'অনির্ধারিত';
  const monthName = BN_MONTHS[Number(m[2]) - 1] || m[2];
  return `${monthName}, ${toBengaliDigits(m[1])}`;
}

function formatGormil(expected: number, deposited: number): {
  text: string;
  shortfall: number;
} {
  if (expected <= 0) {
    return { text: '', shortfall: 0 };
  }
  const diff = Math.round((expected - deposited) * 100) / 100;
  if (Math.abs(diff) < 0.005) {
    return { text: '০', shortfall: 0 };
  }
  if (diff > 0) {
    return { text: fmtBnAmount(diff), shortfall: diff };
  }
  return { text: `বেশি ${fmtBnAmount(Math.abs(diff))}`, shortfall: diff };
}

function formatAggregateGormil(
  shortfallTotal: number,
  excessTotal: number,
  expectedTotal: number
): string {
  const sf = Math.round(shortfallTotal * 100) / 100;
  const ex = Math.round(excessTotal * 100) / 100;
  if (sf >= 0.005 && ex >= 0.005) {
    return `কম: ${fmtBnAmount(sf)}\nবেশি: ${fmtBnAmount(ex)}`;
  }
  if (sf >= 0.005) {
    return fmtBnAmount(sf);
  }
  if (ex >= 0.005) {
    return `বেশি ${fmtBnAmount(ex)}`;
  }
  return expectedTotal > 0 ? '০' : '';
}

interface RegisterSubRow {
  key: string;
  subType: 'main' | 'tax' | 'vat';
  orgDesc: string;
  khatLabel: string;
  new37Code: string;
  qtyRateText: string;
  expectedNum: number;
  challanNo: string;
  challanDate: string;
  depositedNum: number;
  gormilText: string;
  shortfall: number;
  comment: string;
  customFields?: Record<string, string>;
  canSign: boolean;
}

interface DateGroupSummary {
  dateKey: string;
  dateLabel: string;
  rowCount: number;
  mainCount: number;
  taxCount: number;
  vatCount: number;
  totalChallanCount: number;
  qtyTotal: number;
  expectedTotal: number;
  mainDeposited: number;
  taxDeposited: number;
  vatDeposited: number;
  combinedDeposited: number;
  gormilTotal: number;
  gormilText: string;
}

interface MonthlyCategorySummary {
  khatName: string;
  mainCount: number;
  taxCount: number;
  vatCount: number;
  totalChallans: number;
  qtyTotal: number;
  mainAmount: number;
  vatAmount: number;
  taxAmount: number;
  combinedAmount: number;
}

interface MonthlyTopSheetGroup {
  monthKey: string;
  monthLabel: string;
  categories: MonthlyCategorySummary[];
  monthTotals: {
    mainCount: number;
    taxCount: number;
    vatCount: number;
    totalChallans: number;
    qtyTotal: number;
    mainAmount: number;
    vatAmount: number;
    taxAmount: number;
    combinedAmount: number;
  };
}

interface ChunkedPageRow {
  row: ChallanReportRow;
  globalIndex: number;
  subs: RegisterSubRow[];
  dateSummary?: DateGroupSummary;
}

type FlatRegisterUnit =
  | {
      kind: 'sub';
      row: ChallanReportRow;
      globalIndex: number;
      subIdx: number;
      totalSubs: number;
      sub: RegisterSubRow;
      allSubs: RegisterSubRow[];
    }
  | {
      kind: 'dateSummary';
      globalIndex: number;
      dateSummary: DateGroupSummary;
    };

export function ReportView({
  unions,
  khats = [],
  settings = DEFAULT_SETTINGS,
  recordsCount,
  allRecords = [],
  onSyncSheet,
  syncing = false,
}: ReportViewProps) {
  const [registerType, setRegisterType] = useState<RegisterType>('grain');
  const [orientation, setOrientation] = useState<PageOrientation>('portrait');
  const [previewScale, setPreviewScale] = useState<number | null>(0.39);
  const [datePreset, setDatePreset] = useState<
    'today' | 'thisMonth' | 'lastMonth' | 'all' | 'custom'
  >('thisMonth');
  const [startDateIso, setStartDateIso] = useState(getMonthStartIso);
  const [endDateIso, setEndDateIso] = useState(getTodayIso);
  const [category, setCategory] = useState('সকল');
  const [actionType, setActionType] = useState('সকল');
  const [unionName, setUnionName] = useState('সব ইউনিয়ন');

  const [report, setReport] = useState<ChallanReportResponse | null>(null);
  const [appliedMeta, setAppliedMeta] = useState<{
    registerType: RegisterType;
    startISO: string;
    endISO: string;
    allDates?: boolean;
    category: string;
    actionType: string;
    unionName: string;
  } | null>(null);
  const [statusText, setStatusText] = useState('');
  const [loading, setLoading] = useState(false);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfProgress, setPdfProgress] = useState<PdfExportProgress | null>(null);
  const [measuredPages, setMeasuredPages] = useState<FlatRegisterUnit[][] | null>(
    null
  );
  const [fontsReadyTick, setFontsReadyTick] = useState(0);
  const [sigImgTick, setSigImgTick] = useState(0);
  const activeScaleRef = useRef(0.39);

  useEffect(() => {
    setPreviewScale(0.39);
  }, [orientation]);

  function stepPreviewZoom(delta: number) {
    const base = activeScaleRef.current || 0.39;
    const next = Math.min(1.5, Math.max(0.2, Number((base + delta).toFixed(2))));
    setPreviewScale(next);
  }

  const printAreaRef = useRef<HTMLDivElement | null>(null);
  const measurePageRef = useRef<HTMLDivElement | null>(null);
  const measureHeaderRef = useRef<HTMLDivElement | null>(null);
  const measureTheadRef = useRef<HTMLTableSectionElement | null>(null);
  const measureTbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const measureTotalsRef = useRef<HTMLTableRowElement | null>(null);
  const measureFooterRef = useRef<HTMLDivElement | null>(null);

  const startDateInputRef = useRef<HTMLInputElement | null>(null);
  const endDateInputRef = useRef<HTMLInputElement | null>(null);
  const touchStartXRef = useRef<number | null>(null);
  const userSelectedDateRef = useRef(false);
  const prevRecordsCountRef = useRef(recordsCount);

  const activeFiscalYear = useMemo(
    () => getActiveFiscalYearConfig(settings),
    [settings]
  );
  const prevFiscalYearIdRef = useRef(activeFiscalYear.id);

  useEffect(() => {
    let active = true;
    void warmPdfExporter(orientation).then(() => {
      if (active) setFontsReadyTick((n) => n + 1);
    });
    return () => {
      active = false;
    };
  }, [orientation]);

  const activeKhats = useMemo(() => {
    const list = khats.length > 0 ? khats : DEFAULT_SETTINGS.khats;
    return list.filter((k) => k.group === registerType);
  }, [khats, registerType]);

  const categoryOptions = useMemo(() => {
    const dynamicNames = activeKhats.map((k) => k.name);
    if (dynamicNames.length > 0) return dynamicNames;
    return [...CHALLAN_CATEGORIES];
  }, [activeKhats]);

  const feeLookupMap = useMemo(() => {
    const list =
      settings.licenseFees && settings.licenseFees.length > 0
        ? settings.licenseFees
        : DEFAULT_LICENSE_FEES;
    const map = new Map<string, (typeof list)[number]>();
    for (const f of list) {
      map.set(f.khatName.trim(), f);
    }
    return map;
  }, [settings.licenseFees]);

  const customCols = useMemo(() => {
    const cols = settings.customColumns || [];
    return cols.filter((c) =>
      registerType === 'grain'
        ? c.includeInGrainRegister
        : c.includeInLicenseRegister
    );
  }, [settings.customColumns, registerType]);

  function applyPreset(
    preset: 'today' | 'thisMonth' | 'lastMonth' | 'all',
    isUserAction = true
  ) {
    if (isUserAction) {
      userSelectedDateRef.current = true;
    }
    setDatePreset(preset);
    const now = new Date();
    const toIso = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
        d.getDate()
      ).padStart(2, '0')}`;

    let nextStart = startDateIso;
    let nextEnd = endDateIso;
    let isAll = false;

    if (preset === 'today') {
      const today = toIso(now);
      nextStart = today;
      nextEnd = today;
    } else if (preset === 'thisMonth') {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      nextStart = toIso(start);
      nextEnd = toIso(now);
    } else if (preset === 'lastMonth') {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const end = new Date(now.getFullYear(), now.getMonth(), 0);
      nextStart = toIso(start);
      nextEnd = toIso(end);
    } else {
      nextStart = activeFiscalYear.startDate;
      nextEnd = activeFiscalYear.endDate;
      isAll = true;
    }

    setStartDateIso(nextStart);
    setEndDateIso(nextEnd);
    void runReport({
      startISO: nextStart,
      endISO: nextEnd,
      allDates: isAll,
    });
  }

  async function runReport(overrides?: {
    registerType?: RegisterType;
    startISO?: string;
    endISO?: string;
    category?: string;
    actionType?: string;
    unionName?: string;
    allDates?: boolean;
  }) {
    const effectiveType = overrides?.registerType ?? registerType;
    const effectiveCategory =
      overrides?.category !== undefined
        ? overrides.category
        : overrides?.registerType
          ? 'সকল'
          : category;
    const effectiveAction =
      overrides?.actionType !== undefined
        ? overrides.actionType
        : overrides?.registerType
          ? 'সকল'
          : actionType;
    const effectiveUnion = overrides?.unionName ?? unionName;
    const startISO = overrides?.startISO ?? startDateIso;
    const endISO = overrides?.endISO ?? endDateIso;
    const useAllDates = overrides?.allDates ?? datePreset === 'all';

    if (!useAllDates) {
      if (!startISO || !endISO) {
        setStatusText('তারিখ নির্বাচন করুন');
        return;
      }
      if (startISO > endISO) {
        setStatusText('শুরুর তারিখ বড় হতে পারবে না');
        return;
      }
    }

    setLoading(true);
    setStatusText('');
    try {
      const params = new URLSearchParams({
        startDate: useAllDates ? 'ALL' : startISO,
        endDate: useAllDates ? 'ALL' : endISO,
        allDates: useAllDates ? 'true' : 'false',
        registerType: effectiveType,
        category:
          effectiveCategory === 'সকল' ? 'সব ক্যাটেগরি' : effectiveCategory,
        actionType:
          effectiveType === 'license' && effectiveAction !== 'সকল'
            ? effectiveAction
            : '',
        unionName: effectiveUnion,
        fiscalYear: activeFiscalYear.id,
      });
      const res = await apiFetch(`/api/report?${params.toString()}`);
      const json = (await res.json()) as ChallanReportResponse & {
        message?: string;
      };
      if (!res.ok || !json.success) {
        throw new Error(json.message || 'রেজিস্টার তৈরি ব্যর্থ।');
      }

      if (
        json.rows.length === 0 &&
        (json.totalInGroup ?? 0) > 0 &&
        !useAllDates &&
        !userSelectedDateRef.current
      ) {
        const allParams = new URLSearchParams({
          startDate: 'ALL',
          endDate: 'ALL',
          allDates: 'true',
          registerType: effectiveType,
          category:
            effectiveCategory === 'সকল' ? 'সব ক্যাটেগরি' : effectiveCategory,
          actionType:
            effectiveType === 'license' && effectiveAction !== 'সকল'
              ? effectiveAction
              : '',
          unionName: effectiveUnion,
          fiscalYear: activeFiscalYear.id,
        });
        const allRes = await apiFetch(`/api/report?${allParams.toString()}`);
        const allJson = (await allRes.json()) as ChallanReportResponse & {
          message?: string;
        };
        if (allRes.ok && allJson.success && allJson.rows.length > 0) {
          const validDates = allJson.rows
            .map((r) => r.challanDate)
            .filter(Boolean)
            .sort();
          const minIso = validDates[0] || activeFiscalYear.startDate;
          const maxIso = validDates[validDates.length - 1] || getTodayIso();
          setDatePreset('all');
          setStartDateIso(minIso);
          setEndDateIso(maxIso);
          setReport(allJson);
          setAppliedMeta({
            registerType: effectiveType,
            startISO: minIso,
            endISO: maxIso,
            allDates: true,
            category: effectiveCategory,
            actionType: effectiveAction,
            unionName: effectiveUnion,
          });
          setStatusText(
            `${toBengaliDigits(
              countChallanBreakdown(allJson.rows).totalChallans
            )}টি`
          );
          return;
        }
      }

      let displayStart = startISO;
      let displayEnd = endISO;
      if (useAllDates && json.rows.length > 0) {
        const validDates = json.rows
          .map((r) => r.challanDate)
          .filter(Boolean)
          .sort();
        if (validDates.length > 0) {
          displayStart = validDates[0];
          displayEnd = validDates[validDates.length - 1];
        }
      }

      setReport(json);
      setAppliedMeta({
        registerType: effectiveType,
        startISO: displayStart,
        endISO: displayEnd,
        allDates: useAllDates,
        category: effectiveCategory,
        actionType: effectiveAction,
        unionName: effectiveUnion,
      });
      setStatusText(
        `${toBengaliDigits(countChallanBreakdown(json.rows).totalChallans)}টি`
      );
    } catch (err) {
      setStatusText(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void runReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (
      recordsCount !== undefined &&
      recordsCount !== prevRecordsCountRef.current
    ) {
      prevRecordsCountRef.current = recordsCount;
      void runReport();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recordsCount]);

  useEffect(() => {
    if (activeFiscalYear.id !== prevFiscalYearIdRef.current) {
      prevFiscalYearIdRef.current = activeFiscalYear.id;
      void runReport();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFiscalYear.id]);

  function switchRegisterType(next: RegisterType) {
    if (next === registerType) return;
    setRegisterType(next);
    setCategory('সকল');
    setActionType('সকল');
    void runReport({
      registerType: next,
      category: 'সকল',
      actionType: 'সকল',
    });
  }

  function handleSwipeStart(e: TouchEvent<HTMLDivElement>) {
    touchStartXRef.current = e.changedTouches[0]?.clientX ?? null;
  }

  function handleSwipeEnd(e: TouchEvent<HTMLDivElement>) {
    if (touchStartXRef.current === null) return;
    const endX = e.changedTouches[0]?.clientX ?? touchStartXRef.current;
    const dx = endX - touchStartXRef.current;
    touchStartXRef.current = null;
    if (Math.abs(dx) < 55) return;
    if (dx < 0 && registerType === 'grain') {
      switchRegisterType('license');
    } else if (dx > 0 && registerType === 'license') {
      switchRegisterType('grain');
    }
  }

  async function downloadPdf() {
    if (!report || pdfLoading) return;
    const targetEl = printAreaRef.current;
    if (!targetEl) return;

    setPdfLoading(true);
    setPdfProgress(null);
    try {
      const fileTag =
        (appliedMeta?.registerType ?? registerType) === 'grain'
          ? 'Grain_Register'
          : 'License_Register';
      await downloadNikoshPdf(
        targetEl,
        `${fileTag}_${appliedMeta?.startISO || 'report'}.pdf`,
        orientation,
        {
          onProgress: (p) => setPdfProgress(p),
        }
      );
    } catch (err) {
      setStatusText(err instanceof Error ? err.message : 'PDF ব্যর্থ।');
    } finally {
      setPdfLoading(false);
      setPdfProgress(null);
    }
  }

  function downloadExcelCsv() {
    if (!report || !appliedMeta) return;
    const headers = [
      'ক্রমিক',
      'ডিলার/লাইসেন্সধারী',
      'ইউনিয়ন',
      'খাত',
      'প্রতিষ্ঠান ও বিবরণ',
      'অর্থনৈতিক কোড',
      'পরিমাণ (টন)',
      'দর',
      'প্রাপ্য টাকা',
      'চালান নং',
      'চালান তারিখ',
      'জমাকৃত টাকা',
      'গরমিল',
      'ডিও নং',
      'ডিও তারিখ',
      'মন্তব্য',
      ...customCols.map((c) => c.label),
    ];
    const escapeCell = (v: unknown) => {
      const s = String(v ?? '').replace(/"/g, '""');
      return `"${s}"`;
    };
    const csvRows: string[] = [headers.map(escapeCell).join(',')];

    allPreparedRows.forEach(({ row, globalIndex, subs, dateSummary }) => {
      subs.forEach((sub, sIdx) => {
        csvRows.push(
          [
            sIdx === 0 ? globalIndex + 1 : '',
            row.dealerName,
            row.unionName,
            sub.khatLabel,
            [
              sub.orgDesc,
              sub.khatLabel ? `খাত: ${sub.khatLabel}` : '',
              sub.new37Code ? `কোড: ${toBengaliDigits(sub.new37Code)}` : '',
            ]
              .filter(Boolean)
              .join(' | '),
            toBengaliDigits(sub.new37Code),
            sIdx === 0 && row.quantity ? Number(row.quantity).toFixed(3) : '',
            sIdx === 0 ? row.rate || '' : '',
            sub.expectedNum || '',
            sub.challanNo,
            showDate(sub.challanDate),
            sub.depositedNum || '',
            sub.gormilText,
            sIdx === 0 ? row.doNo || '' : '',
            sIdx === 0 ? showDate(row.doIssueDate) : '',
            stripEconomicCodeText(
              sub.comment,
              [sub.new37Code, row.new37Code || ''].filter(Boolean)
            ),
            ...customCols.map((col) =>
              toBengaliDigits(
                sub.customFields?.[col.id] ??
                  (sIdx === 0 ? row.customFields?.[col.id] : '') ??
                  ''
              )
            ),
          ]
            .map(escapeCell)
            .join(',')
        );
      });

      if (dateSummary) {
        csvRows.push(
          [
            '',
            `তারিখ ${dateSummary.dateLabel} মোট`,
            `${dateSummary.totalChallanCount}টি চালান`,
            `মূল (${dateSummary.mainCount}টি): ${dateSummary.mainDeposited} | আয়কর (${dateSummary.taxCount}টি): ${dateSummary.taxDeposited}${dateSummary.vatCount > 0 || dateSummary.vatDeposited > 0 ? ` | ভ্যাট (${dateSummary.vatCount}টি): ${dateSummary.vatDeposited}` : ''}`,
            `উভয়ের যোগফল: ${dateSummary.combinedDeposited}`,
            '',
            dateSummary.qtyTotal > 0 ? dateSummary.qtyTotal.toFixed(3) : '',
            '',
            dateSummary.expectedTotal || '',
            'উভয়ের মোট',
            dateSummary.dateLabel,
            dateSummary.combinedDeposited || '',
            dateSummary.gormilText.replace(/\n/g, ' | ') || '',
            '',
            '',
            '',
            ...customCols.map(() => ''),
          ]
            .map(escapeCell)
            .join(',')
        );
      }
    });

    if (monthlyTopSheet.months.length > 0) {
      csvRows.push('');
      csvRows.push(
        ['মাসভিত্তিক ও খাতভিত্তিক সারসংক্ষেপ নোট (টপশীট)'].map(escapeCell).join(',')
      );
      csvRows.push(
        [
          'মাস',
          'খাত',
          'মোট চালান সংখ্যা',
          'মূল চালান সংখ্যা',
          'আয়কর চালান সংখ্যা',
          'ভ্যাট চালান সংখ্যা',
          'পরিমাণ (মে. টন)',
          'মূল খাতের টাকা',
          'ভ্যাট',
          'আয়কর',
          'সর্বমোট টাকা',
        ]
          .map(escapeCell)
          .join(',')
      );
      for (const m of monthlyTopSheet.months) {
        for (const c of m.categories) {
          csvRows.push(
            [
              m.monthLabel,
              c.khatName,
              c.totalChallans,
              c.mainCount,
              c.taxCount,
              c.vatCount,
              c.qtyTotal > 0 ? c.qtyTotal.toFixed(3) : '',
              c.mainAmount,
              c.vatAmount,
              c.taxAmount,
              c.combinedAmount,
            ]
              .map(escapeCell)
              .join(',')
          );
        }
        csvRows.push(
          [
            `${m.monthLabel} মোট`,
            'সকল খাত',
            m.monthTotals.totalChallans,
            m.monthTotals.mainCount,
            m.monthTotals.taxCount,
            m.monthTotals.vatCount,
            m.monthTotals.qtyTotal > 0 ? m.monthTotals.qtyTotal.toFixed(3) : '',
            m.monthTotals.mainAmount,
            m.monthTotals.vatAmount,
            m.monthTotals.taxAmount,
            m.monthTotals.combinedAmount,
          ]
            .map(escapeCell)
            .join(',')
        );
      }
      csvRows.push(
        [
          'সর্বমোট',
          'সকল খাত',
          monthlyTopSheet.grandTotals.totalChallans,
          monthlyTopSheet.grandTotals.mainCount,
          monthlyTopSheet.grandTotals.taxCount,
          monthlyTopSheet.grandTotals.vatCount,
          monthlyTopSheet.grandTotals.qtyTotal > 0
            ? monthlyTopSheet.grandTotals.qtyTotal.toFixed(3)
            : '',
          monthlyTopSheet.grandTotals.mainAmount,
          monthlyTopSheet.grandTotals.vatAmount,
          monthlyTopSheet.grandTotals.taxAmount,
          monthlyTopSheet.grandTotals.combinedAmount,
        ]
          .map(escapeCell)
          .join(',')
      );
    }

    const blob = new Blob(['\uFEFF' + csvRows.join('\n')], {
      type: 'text/csv;charset=utf-8;',
    });
    const csvName = `Challan_Register_${appliedMeta.startISO}_${appliedMeta.endISO}.csv`;
    void saveBlobFile(blob, csvName, 'text/csv;charset=utf-8').catch((err) => {
      setStatusText(
        err instanceof Error ? err.message : 'CSV ডাউনলোড ব্যর্থ হয়েছে।'
      );
    });
  }

  const signatureText =
    settings.officerSignatureText?.trim() || 'উপজেলা খাদ্য নিয়ন্ত্রক';
  const officerName = settings.officerName?.trim() || '';
  const signatureImage = settings.officerSignatureImageDataUrl?.trim() || '';

  function buildGrainSubRows(row: ChallanReportRow): RegisterSubRow[] {
    const subs: RegisterSubRow[] = [];
    const hasDistinctMain =
      Boolean(
        row.challanNo &&
          row.challanNo !== row.incomeTaxChallanNo &&
          row.challanNo !== row.vatChallanNo
      ) || row.amount > 0;
    const hasTax = Boolean(
      row.incomeTaxChallanNo || (row.incomeTaxAmount ?? 0) > 0
    );

    if (hasDistinctMain || !hasTax) {
      const calcExpected = row.expectedAmount > 0 ? row.expectedAmount : 0;
      const gormil = formatGormil(calcExpected, row.amount);
      const qtyLine = row.quantity ? fmtBnQty(row.quantity) : '';
      const rateLine = row.rate ? fmtBnAmount(row.rate) : '';
      const qtyRateText = [qtyLine, rateLine].filter(Boolean).join('\n');

      const canSign =
        row.amount > 0 && (calcExpected <= 0 || gormil.shortfall <= 0);

      const cleanMain = sanitizeRegisterSubRowText({
        orgText: row.toOrganization,
        descText: row.description,
        commentText: row.comment || '',
        knownCode: row.new37Code,
        fallbackOrg: 'খাদ্য অধিদপ্তর',
      });

      subs.push({
        key: `${row.recordId}-main`,
        subType: 'main',
        orgDesc: cleanMain.orgDesc,
        khatLabel: row.category,
        new37Code: cleanMain.code,
        qtyRateText,
        expectedNum: calcExpected,
        challanNo:
          row.challanNo &&
          row.challanNo !== row.incomeTaxChallanNo &&
          row.challanNo !== row.vatChallanNo
            ? row.challanNo
            : '',
        challanDate: showDate(row.challanDate),
        depositedNum: row.amount,
        gormilText: gormil.text,
        shortfall: gormil.shortfall,
        comment: cleanMain.comment,
        customFields: row.customFields,
        canSign,
      });
    }

    if (hasTax) {
      const taxAmt = Number(row.incomeTaxAmount || 0);
      const expectedTax = Number(row.expectedTaxAmount || 0);
      const gormil = formatGormil(expectedTax, taxAmt);
      const canSign =
        taxAmt > 0 && (expectedTax <= 0 || gormil.shortfall <= 0);
      const taxSplit = splitTaxDepartmentAndExtra(
        row.taxDepartment || '',
        row.taxCode || undefined
      );
      const rescuedCode =
        toEnglishDigits(String(row.taxCode || '')).trim() ||
        taxSplit.code ||
        extractEconomicCodeFromText(
          [
            row.taxDepartment,
            row.taxExtra,
            row.taxComment,
            !hasDistinctMain ? row.description : '',
            !hasDistinctMain ? row.comment : '',
            !hasDistinctMain ? row.toOrganization : '',
          ]
            .filter(Boolean)
            .join(' ')
        ) ||
        (!hasDistinctMain ? toEnglishDigits(String(row.new37Code || '')).trim() : '');
      const cleanOrg =
        stripEconomicCodeText(taxSplit.institution, rescuedCode) ||
        'কর অঞ্চল বরিশাল';
      const defaultCommissionTaxComment = buildDefaultCommissionTaxComment(
        row.category,
        row.incomeTaxDate || row.challanDate,
        row.incomeTaxChallanNo
      );
      const fallbackProvider =
        !row.taxComment &&
        !defaultCommissionTaxComment &&
        (row.submittedThrough || row.submittedOnBehalfOf)
          ? `প্রদানকারী: ${row.submittedThrough || row.submittedOnBehalfOf}`
          : '';
      const mainProviderMatch =
        !row.taxComment &&
        !defaultCommissionTaxComment &&
        !fallbackProvider &&
        row.comment
          ? row.comment.match(/প্রদানকারী\s*[:：]\s*[^|\n]+/i)?.[0] || ''
          : '';
      const topComment = stripEconomicCodeText(
        row.taxComment ||
          defaultCommissionTaxComment ||
          fallbackProvider ||
          (hasDistinctMain ? mainProviderMatch : row.comment || ''),
        [rescuedCode, row.new37Code || ''].filter(Boolean)
      );
      const bottomExtra = stripEconomicCodeText(
        row.taxExtra || taxSplit.extra || '',
        [rescuedCode, row.new37Code || ''].filter(Boolean)
      );
      const combinedComment = [
        topComment,
        bottomExtra && !topComment.includes(bottomExtra) ? bottomExtra : '',
      ]
        .filter(Boolean)
        .join('\n');

      subs.push({
        key: `${row.recordId}-tax`,
        subType: 'tax',
        orgDesc: cleanOrg,
        khatLabel: 'আয়কর',
        new37Code: rescuedCode,
        qtyRateText: row.quantity ? fmtBnQty(row.quantity) : '',
        expectedNum: expectedTax,
        challanNo: row.incomeTaxChallanNo || '',
        challanDate: showDate(row.incomeTaxDate || row.challanDate),
        depositedNum: taxAmt,
        gormilText: gormil.text,
        shortfall: gormil.shortfall,
        comment: combinedComment,
        customFields: row.taxCustomFields,
        canSign,
      });
    }

    return subs;
  }

  function buildLicenseSubRows(row: ChallanReportRow): RegisterSubRow[] {
    const subs: RegisterSubRow[] = [];
    const fee = feeLookupMap.get(row.category.trim());
    const actionLabel = row.licenseActionType || 'নতুন';

    const hasDistinctMain =
      Boolean(
        row.challanNo &&
          row.challanNo !== row.incomeTaxChallanNo &&
          row.challanNo !== row.vatChallanNo
      ) || row.amount > 0;
    const hasTax = Boolean(
      row.incomeTaxChallanNo || (row.incomeTaxAmount ?? 0) > 0
    );
    const hasVat = Boolean(row.vatChallanNo || (row.vatAmount ?? 0) > 0);

    if (hasDistinctMain || (!hasTax && !hasVat)) {
      const feeFromSettings =
        actionLabel === 'নবায়ন' ? fee?.renewalFee || 0 : fee?.newFee || 0;
      const expectedFee =
        row.expectedAmount > 0 ? row.expectedAmount : feeFromSettings;
      const gormil = formatGormil(expectedFee, row.amount);
      const canSign =
        row.amount > 0 && (expectedFee <= 0 || gormil.shortfall <= 0);
      const cleanLicMain = sanitizeRegisterSubRowText({
        orgText: row.toOrganization,
        descText: row.description,
        commentText: row.comment || '',
        knownCode: row.new37Code,
        fallbackOrg: row.category,
      });

      subs.push({
        key: `${row.recordId}-lic-main`,
        subType: 'main',
        orgDesc: cleanLicMain.orgDesc,
        khatLabel: `${row.category}${actionLabel ? ` (${actionLabel})` : ''}`,
        new37Code: cleanLicMain.code,
        qtyRateText: '',
        expectedNum: expectedFee,
        challanNo:
          row.challanNo &&
          row.challanNo !== row.incomeTaxChallanNo &&
          row.challanNo !== row.vatChallanNo
            ? row.challanNo
            : '',
        challanDate: showDate(row.challanDate),
        depositedNum: row.amount,
        gormilText: gormil.text,
        shortfall: gormil.shortfall,
        comment: cleanLicMain.comment,
        customFields: row.customFields,
        canSign,
      });
    }

    if (hasTax) {
      const taxAmt = Number(row.incomeTaxAmount || 0);
      const expectedTax =
        row.expectedTaxAmount > 0 ? row.expectedTaxAmount : fee?.taxAmount || 0;
      const gormil = formatGormil(expectedTax, taxAmt);
      const taxSplit = splitTaxDepartmentAndExtra(
        row.taxDepartment || '',
        row.taxCode || undefined
      );
      const rescuedCode =
        toEnglishDigits(String(row.taxCode || '')).trim() ||
        taxSplit.code ||
        extractEconomicCodeFromText(
          [
            row.taxDepartment,
            row.taxExtra,
            row.taxComment,
            !hasDistinctMain ? row.description : '',
            !hasDistinctMain ? row.comment : '',
            !hasDistinctMain ? row.toOrganization : '',
          ]
            .filter(Boolean)
            .join(' ')
        ) ||
        (!hasDistinctMain ? toEnglishDigits(String(row.new37Code || '')).trim() : '');
      const cleanOrg =
        stripEconomicCodeText(taxSplit.institution, rescuedCode) ||
        'কর অঞ্চল বরিশাল';
      const fallbackProvider =
        !row.taxComment && (row.submittedThrough || row.submittedOnBehalfOf)
          ? `প্রদানকারী: ${row.submittedThrough || row.submittedOnBehalfOf}`
          : '';
      const mainProviderMatch = !row.taxComment && !fallbackProvider && row.comment
        ? row.comment.match(/প্রদানকারী\s*[:：]\s*[^|\n]+/i)?.[0] || ''
        : '';
      const topComment = stripEconomicCodeText(
        row.taxComment ||
          fallbackProvider ||
          (hasDistinctMain ? mainProviderMatch : row.comment || ''),
        [rescuedCode, row.new37Code || ''].filter(Boolean)
      );
      const bottomExtra = stripEconomicCodeText(
        row.taxExtra || taxSplit.extra || '',
        [rescuedCode, row.new37Code || ''].filter(Boolean)
      );
      const combinedComment = [
        topComment,
        bottomExtra && !topComment.includes(bottomExtra) ? bottomExtra : '',
      ]
        .filter(Boolean)
        .join('\n');

      subs.push({
        key: `${row.recordId}-lic-tax`,
        subType: 'tax',
        orgDesc: cleanOrg,
        khatLabel: 'আয়কর',
        new37Code: rescuedCode,
        qtyRateText: '',
        expectedNum: expectedTax,
        challanNo: row.incomeTaxChallanNo || '',
        challanDate: showDate(row.incomeTaxDate || row.challanDate),
        depositedNum: taxAmt,
        gormilText: gormil.text,
        shortfall: gormil.shortfall,
        comment: combinedComment,
        customFields: row.taxCustomFields,
        canSign: taxAmt > 0 && (expectedTax <= 0 || gormil.shortfall <= 0),
      });
    }

    if (hasVat) {
      const vatAmt = Number(row.vatAmount || 0);
      const expectedVat = fee?.vatAmount || 0;
      const gormil = formatGormil(expectedVat, vatAmt);
      const vatSplit = splitTaxDepartmentAndExtra(
        row.taxDepartment || '',
        row.vatCode || undefined
      );
      const rescuedCode =
        toEnglishDigits(String(row.vatCode || '')).trim() ||
        vatSplit.code ||
        extractEconomicCodeFromText(
          [
            row.taxDepartment,
            row.taxExtra,
            row.taxComment,
            !hasDistinctMain ? row.description : '',
            !hasDistinctMain ? row.comment : '',
            !hasDistinctMain ? row.toOrganization : '',
          ]
            .filter(Boolean)
            .join(' ')
        ) ||
        (!hasDistinctMain && !hasTax
          ? toEnglishDigits(String(row.new37Code || '')).trim()
          : '');
      const cleanOrg =
        stripEconomicCodeText(vatSplit.institution, rescuedCode) || 'ভ্যাট';
      const fallbackProvider =
        !row.taxComment && (row.submittedThrough || row.submittedOnBehalfOf)
          ? `প্রদানকারী: ${row.submittedThrough || row.submittedOnBehalfOf}`
          : '';
      const mainProviderMatch = !row.taxComment && !fallbackProvider && row.comment
        ? row.comment.match(/প্রদানকারী\s*[:：]\s*[^|\n]+/i)?.[0] || ''
        : '';
      const topComment = stripEconomicCodeText(
        row.taxComment ||
          fallbackProvider ||
          (hasDistinctMain || hasTax ? mainProviderMatch : row.comment || ''),
        [rescuedCode, row.new37Code || ''].filter(Boolean)
      );
      const bottomExtra = stripEconomicCodeText(
        row.taxExtra || vatSplit.extra || '',
        [rescuedCode, row.new37Code || ''].filter(Boolean)
      );
      const combinedComment = [
        topComment,
        bottomExtra && !topComment.includes(bottomExtra) ? bottomExtra : '',
      ]
        .filter(Boolean)
        .join('\n');

      subs.push({
        key: `${row.recordId}-lic-vat`,
        subType: 'vat',
        orgDesc: cleanOrg,
        khatLabel: 'ভ্যাট',
        new37Code: rescuedCode,
        qtyRateText: '',
        expectedNum: expectedVat,
        challanNo: row.vatChallanNo || '',
        challanDate: showDate(row.vatDate || row.challanDate),
        depositedNum: vatAmt,
        gormilText: gormil.text,
        shortfall: gormil.shortfall,
        comment: combinedComment,
        customFields: row.vatCustomFields,
        canSign: vatAmt > 0 && (expectedVat <= 0 || gormil.shortfall <= 0),
      });
    }

    return subs;
  }

  const activeMode = appliedMeta?.registerType ?? registerType;

  const sortedReportRows = useMemo(() => {
    if (!report?.rows) return [] as ChallanReportRow[];
    return [...report.rows].sort((a, b) => {
      const da =
        showDate(a.challanDate || a.incomeTaxDate || a.vatDate) || '9999-99-99';
      const dbDate =
        showDate(b.challanDate || b.incomeTaxDate || b.vatDate) || '9999-99-99';
      return da.localeCompare(dbDate) || a.serialNo - b.serialNo;
    });
  }, [report?.rows]);

  const reportBreakdown = useMemo(
    () => countChallanBreakdown(sortedReportRows),
    [sortedReportRows]
  );

  // Fallback heuristic pagination + flat sub-row units + date-wise subtotals + monthly Top-Sheet breakdown
  const {
    allPreparedRows,
    allFlatUnits,
    heuristicPages,
    registerTotals,
    monthlyTopSheet,
  } =
    useMemo(() => {
      const emptyTopSheet = {
        months: [] as MonthlyTopSheetGroup[],
        grandTotals: {
          mainCount: 0,
          taxCount: 0,
          vatCount: 0,
          totalChallans: 0,
          qtyTotal: 0,
          mainAmount: 0,
          vatAmount: 0,
          taxAmount: 0,
          combinedAmount: 0,
        },
      };

      if (!report) {
        return {
          allPreparedRows: [] as ChunkedPageRow[],
          allFlatUnits: [] as FlatRegisterUnit[],
          heuristicPages: [] as FlatRegisterUnit[][],
          registerTotals: {
            expectedTotal: 0,
            depositedTotal: 0,
            mainTotal: 0,
            taxTotal: 0,
            vatTotal: 0,
            gormilTotal: 0,
            gormilText: '',
            qtyTotal: 0,
          },
          monthlyTopSheet: emptyTopSheet,
        };
      }

      let expectedTotal = 0;
      let depositedTotal = 0;
      let mainTotal = 0;
      let taxTotal = 0;
      let vatTotal = 0;
      let shortfallTotal = 0;
      let excessTotal = 0;
      let qtyTotal = 0;

      const preparedBase: ChunkedPageRow[] = sortedReportRows.map((row, idx) => {
        qtyTotal += row.quantity || 0;
        const subs =
          activeMode === 'grain'
            ? buildGrainSubRows(row)
            : buildLicenseSubRows(row);
        for (const s of subs) {
          expectedTotal += s.expectedNum;
          depositedTotal += s.depositedNum;
          if (s.subType === 'main') mainTotal += s.depositedNum;
          else if (s.subType === 'tax') taxTotal += s.depositedNum;
          else if (s.subType === 'vat') vatTotal += s.depositedNum;
          if (s.expectedNum > 0) {
            if (s.shortfall >= 0.005) shortfallTotal += s.shortfall;
            else if (s.shortfall <= -0.005) excessTotal += Math.abs(s.shortfall);
          }
        }
        return { row, globalIndex: idx, subs };
      });

      const getEffectiveDateKey = (row: ChallanReportRow): string =>
        showDate(row.challanDate || row.incomeTaxDate || row.vatDate) || '';

      // Compute date-wise subtotals & attach to the last item of each date group
      const prepared: ChunkedPageRow[] = preparedBase.map((item) => ({ ...item }));
      let groupStart = 0;
      while (groupStart < prepared.length) {
        const dKey = getEffectiveDateKey(prepared[groupStart].row);
        let groupEnd = groupStart;
        while (
          groupEnd + 1 < prepared.length &&
          getEffectiveDateKey(prepared[groupEnd + 1].row) === dKey
        ) {
          groupEnd++;
        }

        let dMainCnt = 0;
        let dTaxCnt = 0;
        let dVatCnt = 0;
        let dQty = 0;
        let dExpected = 0;
        let dMainAmt = 0;
        let dTaxAmt = 0;
        let dVatAmt = 0;
        let dShortfall = 0;
        let dExcess = 0;

        for (let j = groupStart; j <= groupEnd; j++) {
          const item = prepared[j];
          dQty += item.row.quantity || 0;
          const b = countChallanBreakdown([item.row]);
          dMainCnt += b.mainCount;
          dTaxCnt += b.taxCount;
          dVatCnt += b.vatCount;
          for (const s of item.subs) {
            dExpected += s.expectedNum;
            if (s.subType === 'main') dMainAmt += s.depositedNum;
            else if (s.subType === 'tax') dTaxAmt += s.depositedNum;
            else if (s.subType === 'vat') dVatAmt += s.depositedNum;
            if (s.expectedNum > 0) {
              if (s.shortfall >= 0.005) dShortfall += s.shortfall;
              else if (s.shortfall <= -0.005) dExcess += Math.abs(s.shortfall);
            }
          }
        }

        const dCombined = dMainAmt + dTaxAmt + dVatAmt;
        prepared[groupEnd] = {
          ...prepared[groupEnd],
          dateSummary: {
            dateKey: dKey,
            dateLabel: dKey ? showDate(dKey) : 'তারিখবিহীন',
            rowCount: groupEnd - groupStart + 1,
            mainCount: dMainCnt,
            taxCount: dTaxCnt,
            vatCount: dVatCnt,
            totalChallanCount: dMainCnt + dTaxCnt + dVatCnt,
            qtyTotal: dQty,
            expectedTotal: dExpected,
            mainDeposited: dMainAmt,
            taxDeposited: dTaxAmt,
            vatDeposited: dVatAmt,
            combinedDeposited: dCombined,
            gormilTotal: Math.round(dShortfall * 100) / 100,
            gormilText: formatAggregateGormil(dShortfall, dExcess, dExpected),
          },
        };

        groupStart = groupEnd + 1;
      }

      // Compute Monthly Top-Sheet Category Breakdown
      const monthMap = new Map<
        string,
        Map<string, MonthlyCategorySummary>
      >();
      for (const item of prepared) {
        const dKey = getEffectiveDateKey(item.row);
        const monthKey = /^\d{4}-\d{2}/.test(dKey)
          ? dKey.slice(0, 7)
          : 'অনির্ধারিত';
        const khatName =
          String(item.row.category || '').trim() ||
          item.subs[0]?.khatLabel ||
          'অন্যান্য';

        let catMap = monthMap.get(monthKey);
        if (!catMap) {
          catMap = new Map<string, MonthlyCategorySummary>();
          monthMap.set(monthKey, catMap);
        }
        let catEntry = catMap.get(khatName);
        if (!catEntry) {
          catEntry = {
            khatName,
            mainCount: 0,
            taxCount: 0,
            vatCount: 0,
            totalChallans: 0,
            qtyTotal: 0,
            mainAmount: 0,
            vatAmount: 0,
            taxAmount: 0,
            combinedAmount: 0,
          };
          catMap.set(khatName, catEntry);
        }

        const b = countChallanBreakdown([item.row]);
        catEntry.mainCount += b.mainCount;
        catEntry.taxCount += b.taxCount;
        catEntry.vatCount += b.vatCount;
        catEntry.totalChallans += b.totalChallans;
        catEntry.qtyTotal += item.row.quantity || 0;
        for (const s of item.subs) {
          if (s.subType === 'main') catEntry.mainAmount += s.depositedNum;
          else if (s.subType === 'tax') catEntry.taxAmount += s.depositedNum;
          else if (s.subType === 'vat') catEntry.vatAmount += s.depositedNum;
        }
        catEntry.combinedAmount =
          catEntry.mainAmount + catEntry.vatAmount + catEntry.taxAmount;
      }

      const sortedMonthKeys = Array.from(monthMap.keys()).sort((a, b) =>
        a.localeCompare(b)
      );
      const grandTopTotals = {
        mainCount: 0,
        taxCount: 0,
        vatCount: 0,
        totalChallans: 0,
        qtyTotal: 0,
        mainAmount: 0,
        vatAmount: 0,
        taxAmount: 0,
        combinedAmount: 0,
      };
      const months: MonthlyTopSheetGroup[] = sortedMonthKeys.map((mKey) => {
        const categories = Array.from(monthMap.get(mKey)!.values());
        const mTotals = categories.reduce(
          (acc, c) => ({
            mainCount: acc.mainCount + c.mainCount,
            taxCount: acc.taxCount + c.taxCount,
            vatCount: acc.vatCount + c.vatCount,
            totalChallans: acc.totalChallans + c.totalChallans,
            qtyTotal: acc.qtyTotal + c.qtyTotal,
            mainAmount: acc.mainAmount + c.mainAmount,
            vatAmount: acc.vatAmount + c.vatAmount,
            taxAmount: acc.taxAmount + c.taxAmount,
            combinedAmount: acc.combinedAmount + c.combinedAmount,
          }),
          {
            mainCount: 0,
            taxCount: 0,
            vatCount: 0,
            totalChallans: 0,
            qtyTotal: 0,
            mainAmount: 0,
            vatAmount: 0,
            taxAmount: 0,
            combinedAmount: 0,
          }
        );
        grandTopTotals.mainCount += mTotals.mainCount;
        grandTopTotals.taxCount += mTotals.taxCount;
        grandTopTotals.vatCount += mTotals.vatCount;
        grandTopTotals.totalChallans += mTotals.totalChallans;
        grandTopTotals.qtyTotal += mTotals.qtyTotal;
        grandTopTotals.mainAmount += mTotals.mainAmount;
        grandTopTotals.vatAmount += mTotals.vatAmount;
        grandTopTotals.taxAmount += mTotals.taxAmount;
        grandTopTotals.combinedAmount += mTotals.combinedAmount;
        return {
          monthKey: mKey,
          monthLabel: formatBnMonthYear(mKey),
          categories,
          monthTotals: mTotals,
        };
      });

      const gormilTotal = Math.round(shortfallTotal * 100) / 100;
      const gormilText = formatAggregateGormil(
        shortfallTotal,
        excessTotal,
        expectedTotal
      );

      if (prepared.length === 0) {
        return {
          allPreparedRows: [] as ChunkedPageRow[],
          allFlatUnits: [] as FlatRegisterUnit[],
          heuristicPages: [[]] as FlatRegisterUnit[][],
          registerTotals: {
            expectedTotal,
            depositedTotal,
            mainTotal,
            taxTotal,
            vatTotal,
            gormilTotal,
            gormilText,
            qtyTotal,
          },
          monthlyTopSheet: emptyTopSheet,
        };
      }

      const flatUnits: FlatRegisterUnit[] = [];
      for (const item of prepared) {
        item.subs.forEach((sub, subIdx) => {
          flatUnits.push({
            kind: 'sub',
            row: item.row,
            globalIndex: item.globalIndex,
            subIdx,
            totalSubs: item.subs.length,
            sub,
            allSubs: item.subs,
          });
        });
        if (item.dateSummary) {
          flatUnits.push({
            kind: 'dateSummary',
            globalIndex: item.globalIndex,
            dateSummary: item.dateSummary,
          });
        }
      }

      const maxHeightBudget = orientation === 'portrait' ? 880 : 540;
      const descChars = orientation === 'portrait' ? 19 : 29;
      const commentChars = orientation === 'portrait' ? 20 : 32;
      const challanChars = orientation === 'portrait' ? 16 : 20;

      const estimateUnitPx = (unit: FlatRegisterUnit): number => {
        if (unit.kind === 'dateSummary') return 46;
        const s = unit.sub;
        const descLines =
          Math.max(1, Math.ceil((s.orgDesc?.length || 0) / descChars)) +
          (s.khatLabel ? 1 : 0) +
          (s.new37Code ? 2 : 0);
        const commentLines = Math.max(
          1,
          (s.comment || '')
            .split('\n')
            .reduce(
              (acc, ln) =>
                acc + Math.max(1, Math.ceil(ln.length / commentChars)),
              0
            )
        );
        const challanLines =
          Math.max(1, Math.ceil((s.challanNo?.length || 0) / challanChars)) +
          (s.challanDate ? 1 : 0);
        const lines = Math.max(
          descLines,
          commentLines,
          challanLines,
          s.qtyRateText ? 2 : 1,
          2
        );
        return Math.max(40, lines * 17 + 10);
      };

      const chunked: FlatRegisterUnit[][] = [];
      let currentPage: FlatRegisterUnit[] = [];
      let currentPx = 0;

      for (let idx = 0; idx < flatUnits.length; idx++) {
        const unit = flatUnits[idx];
        const unitPx = estimateUnitPx(unit);
        const isLastUnit = idx === flatUnits.length - 1;
        const totalsReserve = isLastUnit ? 42 : 0;

        if (
          currentPage.length > 0 &&
          currentPx + unitPx + totalsReserve > maxHeightBudget
        ) {
          chunked.push(currentPage);
          currentPage = [unit];
          currentPx = unitPx;
        } else {
          currentPage.push(unit);
          currentPx += unitPx;
        }
      }
      if (currentPage.length > 0) {
        chunked.push(currentPage);
      }

      return {
        allPreparedRows: prepared,
        allFlatUnits: flatUnits,
        heuristicPages: chunked,
        registerTotals: {
          expectedTotal,
          depositedTotal,
          mainTotal,
          taxTotal,
          vatTotal,
          gormilTotal,
          gormilText,
          qtyTotal,
        },
        monthlyTopSheet: { months, grandTotals: grandTopTotals },
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [report, sortedReportRows, activeMode, orientation, feeLookupMap, signatureText]);

  const topSheetPages = useMemo(() => {
    if (monthlyTopSheet.months.length === 0) {
      return [] as MonthlyTopSheetGroup[][];
    }
    const maxUnitsPerPage = orientation === 'portrait' ? 13 : 8;
    const chunks: MonthlyTopSheetGroup[][] = [];
    let current: MonthlyTopSheetGroup[] = [];
    let currentUnits = 0;

    for (let i = 0; i < monthlyTopSheet.months.length; i++) {
      const m = monthlyTopSheet.months[i];
      const isLastMonth = i === monthlyTopSheet.months.length - 1;
      const mUnits = m.categories.length + 1;
      const reserveLast = isLastMonth ? 3 : 0;
      if (
        current.length > 0 &&
        currentUnits + mUnits + reserveLast > maxUnitsPerPage
      ) {
        chunks.push(current);
        current = [m];
        currentUnits = mUnits;
      } else {
        current.push(m);
        currentUnits += mUnits;
      }
    }
    if (current.length > 0) {
      chunks.push(current);
    }
    return chunks;
  }, [monthlyTopSheet, orientation]);

  // Full-Year Detailed Category & Monthly Summary for Cover Page (Page 1) & Final Annual Top-Sheet (Last Page)
  const annualBookSummary = useMemo(() => {
    const khatGroupLookup = new Map<string, 'grain' | 'license'>();
    const khatSource = khats.length > 0 ? khats : DEFAULT_SETTINGS.khats;
    for (const k of khatSource) {
      khatGroupLookup.set(k.name.trim(), k.group);
    }
    const inferGroup = (catName: string): 'grain' | 'license' => {
      const clean = catName.trim();
      const matched = khatGroupLookup.get(clean);
      if (matched) return matched;
      if (
        clean.includes('লাইসেন্স') ||
        clean.includes('নবায়ন') ||
        clean.includes('জরিমানা') ||
        clean.includes('ফরম') ||
        clean.includes('আবেদন')
      ) {
        return 'license';
      }
      return 'grain';
    };

    const fyMonths = getFiscalYearMonthSequence(activeFiscalYear);
    const fyPeriodLabel = getFiscalYearDisplayPeriod(activeFiscalYear);

    const catMap = new Map<string, MonthlyCategorySummary>();
    const monthTotalsMap = new Map<
      string,
      {
        monthNum: number;
        shortLabel: string;
        fullLabel: string;
        totalChallans: number;
        mainCount: number;
        taxCount: number;
        vatCount: number;
        qtyTotal: number;
        mainAmount: number;
        vatAmount: number;
        taxAmount: number;
        combinedAmount: number;
      }
    >();

    for (const fm of fyMonths) {
      monthTotalsMap.set(fm.monthKey, {
        monthNum: fm.monthNum,
        shortLabel: fm.shortLabel,
        fullLabel: fm.fullLabel,
        totalChallans: 0,
        mainCount: 0,
        taxCount: 0,
        vatCount: 0,
        qtyTotal: 0,
        mainAmount: 0,
        vatAmount: 0,
        taxAmount: 0,
        combinedAmount: 0,
      });
    }

    const modeRecords = allRecords.filter(
      (r) => inferGroup(r.challanCategory || '') === activeMode
    );
    const unionFilteredRecords =
      appliedMeta && appliedMeta.unionName && appliedMeta.unionName !== 'সব ইউনিয়ন'
        ? modeRecords.filter(
            (r) => (r.unionName || '').trim() === appliedMeta.unionName.trim()
          )
        : modeRecords;
    const yearRecords = unionFilteredRecords.filter(
      (r) =>
        resolveRecordFiscalYear(r, settings.fiscalYears, activeFiscalYear.id) ===
        activeFiscalYear.id
    );

    const sourceList: Array<{
      category: string;
      isoDate: string;
      challanNo?: string;
      amount: number;
      incomeTaxChallanNo?: string;
      incomeTaxAmount: number;
      vatChallanNo?: string;
      vatAmount: number;
      quantity: number;
    }> =
      yearRecords.length > 0
        ? yearRecords.map((r) => ({
            category: String(r.challanCategory || '').trim() || 'অন্যান্য',
            isoDate:
              showDate(
                r.challanDate || r.incomeTaxDate || r.vatDate || r.date || ''
              ) || '',
            challanNo: r.challanNo,
            amount: toNumericValue(r.amount),
            incomeTaxChallanNo: r.incomeTaxChallanNo,
            incomeTaxAmount: toNumericValue(r.incomeTaxAmount),
            vatChallanNo: r.vatChallanNo,
            vatAmount: toNumericValue(r.vatAmount),
            quantity: toNumericValue(r.quantity),
          }))
        : sortedReportRows.map((r) => ({
            category: String(r.category || '').trim() || 'অন্যান্য',
            isoDate:
              showDate(r.challanDate || r.incomeTaxDate || r.vatDate || '') || '',
            challanNo: r.challanNo,
            amount: Number(r.amount || 0),
            incomeTaxChallanNo: r.incomeTaxChallanNo,
            incomeTaxAmount: Number(r.incomeTaxAmount || 0),
            vatChallanNo: r.vatChallanNo,
            vatAmount: Number(r.vatAmount || 0),
            quantity: Number(r.quantity || 0),
          }));

    const grand = {
      mainCount: 0,
      taxCount: 0,
      vatCount: 0,
      totalChallans: 0,
      qtyTotal: 0,
      mainAmount: 0,
      vatAmount: 0,
      taxAmount: 0,
      combinedAmount: 0,
      activeMonthsCount: 0,
    };

    for (const item of sourceList) {
      const b = countChallanBreakdown([item]);
      const combined = item.amount + item.vatAmount + item.incomeTaxAmount;

      let catEntry = catMap.get(item.category);
      if (!catEntry) {
        catEntry = {
          khatName: item.category,
          mainCount: 0,
          taxCount: 0,
          vatCount: 0,
          totalChallans: 0,
          qtyTotal: 0,
          mainAmount: 0,
          vatAmount: 0,
          taxAmount: 0,
          combinedAmount: 0,
        };
        catMap.set(item.category, catEntry);
      }
      catEntry.mainCount += b.mainCount;
      catEntry.taxCount += b.taxCount;
      catEntry.vatCount += b.vatCount;
      catEntry.totalChallans += b.totalChallans;
      catEntry.qtyTotal += item.quantity;
      catEntry.mainAmount += item.amount;
      catEntry.vatAmount += item.vatAmount;
      catEntry.taxAmount += item.incomeTaxAmount;
      catEntry.combinedAmount += combined;

      grand.mainCount += b.mainCount;
      grand.taxCount += b.taxCount;
      grand.vatCount += b.vatCount;
      grand.totalChallans += b.totalChallans;
      grand.qtyTotal += item.quantity;
      grand.mainAmount += item.amount;
      grand.vatAmount += item.vatAmount;
      grand.taxAmount += item.incomeTaxAmount;
      grand.combinedAmount += combined;

      if (/^\d{4}-\d{2}/.test(item.isoDate)) {
        const mk = item.isoDate.slice(0, 7);
        const mEntry = monthTotalsMap.get(mk);
        if (mEntry) {
          mEntry.totalChallans += b.totalChallans;
          mEntry.mainCount += b.mainCount;
          mEntry.taxCount += b.taxCount;
          mEntry.vatCount += b.vatCount;
          mEntry.qtyTotal += item.quantity;
          mEntry.mainAmount += item.amount;
          mEntry.vatAmount += item.vatAmount;
          mEntry.taxAmount += item.incomeTaxAmount;
          mEntry.combinedAmount += combined;
        }
      }
    }

    const categories = Array.from(catMap.values()).sort(
      (a, b) => b.combinedAmount - a.combinedAmount
    );
    const months = Array.from(monthTotalsMap.entries()).map(([mk, m]) => ({
      monthKey: mk,
      ...m,
    }));
    grand.activeMonthsCount = months.filter((m) => m.totalChallans > 0).length;

    return {
      yearLabel: activeFiscalYear.bnLabel,
      periodLabel: fyPeriodLabel,
      categories,
      months,
      totals: grand,
    };
  }, [allRecords, khats, activeMode, appliedMeta, sortedReportRows, settings, activeFiscalYear]);

  const showLicenseDoColumn = useMemo(
    () => Boolean(report?.rows.some((r) => Boolean(r.doNo))),
    [report]
  );

  // Measure real off-screen rendered A4 individual <tr> sub-row & dateSummary heights
  // so every page packs tightly right down to .a4-page-footer without blank bottom gaps!
  useLayoutEffect(() => {
    if (!report || !appliedMeta) {
      setMeasuredPages(null);
      return;
    }
    if (allFlatUnits.length === 0) {
      setMeasuredPages([[]]);
      return;
    }

    const pageEl = measurePageRef.current;
    const headerEl = measureHeaderRef.current;
    const theadEl = measureTheadRef.current;
    const tbodyEl = measureTbodyRef.current;
    const footerEl = measureFooterRef.current;

    if (!pageEl || !headerEl || !theadEl || !tbodyEl || !footerEl) {
      setMeasuredPages(null);
      return;
    }

    const cs = window.getComputedStyle(pageEl);
    const padTop = parseFloat(cs.paddingTop) || 0;
    const padBottom = parseFloat(cs.paddingBottom) || 0;
    const pageInnerH = pageEl.clientHeight - padTop - padBottom;
    const headerH = headerEl.getBoundingClientRect().height;
    const theadH = theadEl.getBoundingClientRect().height;
    const footerH = footerEl.getBoundingClientRect().height;
    const totalsH =
      measureTotalsRef.current?.getBoundingClientRect().height || 34;

    // Account for .a4-page-content bottom spacing + tiny sub-pixel margin
    const availableTbodyH = Math.max(
      140,
      pageInnerH - headerH - theadH - footerH - 8
    );

    const unitHeights = new Map<string, number>();
    const allTrs = Array.from(
      tbodyEl.querySelectorAll<HTMLTableRowElement>('tr[data-measure-unit]')
    );
    for (const tr of allTrs) {
      const key = tr.dataset.measureUnit;
      if (key) {
        unitHeights.set(key, tr.getBoundingClientRect().height || 30);
      }
    }

    const packed: FlatRegisterUnit[][] = [];
    let currentPage: FlatRegisterUnit[] = [];
    let currentH = 0;

    for (let i = 0; i < allFlatUnits.length; i++) {
      const unit = allFlatUnits[i];
      const uKey =
        unit.kind === 'sub'
          ? `sub-${unit.globalIndex}-${unit.subIdx}`
          : `ds-${unit.globalIndex}`;
      const rawH = unitHeights.get(uKey) || 34;
      const isLast = i === allFlatUnits.length - 1;
      const reserveTotals = isLast ? totalsH + 2 : 0;

      if (
        currentPage.length > 0 &&
        currentH + rawH + reserveTotals > availableTbodyH
      ) {
        packed.push(currentPage);
        currentPage = [unit];
        // Continuation sub-row gets dealer cell on new page; guarantee min dealer height safety
        currentH = unit.kind === 'sub' && unit.subIdx > 0 ? Math.max(rawH, 54) : rawH;
      } else {
        currentPage.push(unit);
        currentH += rawH;
      }
    }

    if (currentPage.length > 0) {
      packed.push(currentPage);
    }

    setMeasuredPages(packed.length > 0 ? packed : [[]]);
  }, [
    report,
    appliedMeta,
    allFlatUnits,
    activeMode,
    orientation,
    customCols,
    showLicenseDoColumn,
    signatureImage,
    officerName,
    signatureText,
    settings.leftLogoDataUrl,
    settings.rightLogoDataUrl,
    settings.logoSizePx,
    settings.logoFitMode,
    settings.showLogosOnRegister,
    fontsReadyTick,
    sigImgTick,
  ]);

  const pages = measuredPages ?? heuristicPages;

  // Column order: ক্রমিক | খাত, ডিলার ও ইউনিয়ন | প্রতিষ্ঠান ও বিবরণ | ... | মন্তব্য | [CustomCols] | ডিও নং ও তারিখ | স্বাক্ষর
  // Normalize column widths so sum ALWAYS equals strictly 100% (prevents border overflow & clipping)
  const grainWidths = useMemo(() => {
    const base = [4.7, 10.5, 17.5, 6.8, 7.2, 12.3, 7.2, 5.3, 14.3]; // 85.8
    const customWeights = customCols.map(() => 5);
    const all = [...base, ...customWeights, 7.2, 7.0]; // DO = 7.2, Signature = 7.0 -> 100.0
    const total = all.reduce((a, b) => a + b, 0);
    return all.map((w) => `${((w / total) * 100).toFixed(2)}%`);
  }, [customCols]);

  const licenseWidths = useMemo(() => {
    const base = [4.7, 11.5, 17.5, 12.3, 7.4, 7.4, 5.3, 19.7]; // 85.8
    const customWeights = customCols.map(() => 5);
    const doWeight = showLicenseDoColumn ? [7.2] : [];
    const all = [...base, ...customWeights, ...doWeight, 7.0]; // Signature = 7.0 (LAST)
    const total = all.reduce((a, b) => a + b, 0);
    return all.map((w) => `${((w / total) * 100).toFixed(2)}%`);
  }, [customCols, showLicenseDoColumn]);

  const customPenalty = Math.min(2, customCols.length * 0.45);
  const cellFontPx =
    orientation === 'portrait'
      ? `${(13.5 - customPenalty).toFixed(1)}px`
      : `${(14.5 - customPenalty).toFixed(1)}px`;
  const theadFontPx =
    orientation === 'portrait'
      ? `${(12.5 - customPenalty * 0.8).toFixed(1)}px`
      : `${(13.5 - customPenalty * 0.8).toFixed(1)}px`;
  const compactDetailFontPx =
    orientation === 'portrait'
      ? `${(12.0 - customPenalty * 0.7).toFixed(1)}px`
      : `${(13.0 - customPenalty * 0.7).toFixed(1)}px`;
  const compactSubFontPx =
    orientation === 'portrait'
      ? `${(11.0 - customPenalty * 0.6).toFixed(1)}px`
      : `${(11.5 - customPenalty * 0.6).toFixed(1)}px`;
  const cellPad = orientation === 'portrait' ? '3px 3px' : '3.5px 4.5px';
  const cellWrapStyle = {
    overflow: 'visible' as const,
    overflowWrap: 'break-word' as const,
    wordBreak: 'normal' as const,
    lineHeight: 1.32,
  };
  const longTextCellStyle = {
    overflow: 'visible' as const,
    overflowWrap: 'anywhere' as const,
    wordBreak: 'break-word' as const,
    lineHeight: 1.32,
  };

  function formatShortChipDate(iso: string): string {
    if (!iso) return 'তারিখ';
    const parts = iso.split('-');
    if (parts.length !== 3) return toBengaliDigits(iso);
    return toBengaliDigits(`${parts[2]}/${parts[1]}/${parts[0].slice(2)}`);
  }

  function renderGroupSignatureCell(subs: RegisterSubRow[]) {
    const anySigned = subs.some((s) => s.canSign);
    const noShortfall = subs.every(
      (s) => s.expectedNum <= 0 || s.shortfall <= 0
    );
    if (!anySigned || !noShortfall) return null;
    if (signatureImage) {
      return (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '2px',
          }}
        >
          <img
            src={signatureImage}
            alt="স্বাক্ষর"
            style={{
              height: '22px',
              maxWidth: '100%',
              objectFit: 'contain',
              display: 'block',
            }}
          />
          <span style={{ fontSize: compactSubFontPx, lineHeight: 1.15 }}>
            {signatureText}
          </span>
        </div>
      );
    }
    return (
      <span style={{ fontSize: compactSubFontPx, lineHeight: 1.2 }}>
        {signatureText}
      </span>
    );
  }

  const showRegisterLogos = settings.showLogosOnRegister !== false;
  const uploadedLeftLogo = showRegisterLogos
    ? settings.leftLogoDataUrl?.trim() || ''
    : '';
  const uploadedRightLogo = showRegisterLogos
    ? settings.rightLogoDataUrl?.trim() || ''
    : '';
  const registerLogoFit =
    settings.logoFitMode === 'cover' ? ('cover' as const) : ('contain' as const);
  const headerLogoPx = Math.min(
    60,
    Math.max(32, Number(settings.logoSizePx || 56))
  );
  const coverLogoPx = Math.min(
    92,
    Math.max(44, Number(settings.logoSizePx || 56))
  );

  function renderHeaderWithLogos(
    centerContent: ReactElement,
    logoSize: number = headerLogoPx,
    marginBottom: string = orientation === 'portrait' ? '6px' : '8px'
  ) {
    const hasAnyLogo = Boolean(uploadedLeftLogo || uploadedRightLogo);
    if (!hasAnyLogo) {
      return (
        <div
          style={{
            textAlign: 'center',
            marginBottom,
            color: '#000000',
          }}
        >
          {centerContent}
        </div>
      );
    }
    return (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          marginBottom,
          color: '#000000',
        }}
      >
        <div
          style={{
            width: `${logoSize}px`,
            height: `${logoSize}px`,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {uploadedLeftLogo && (
            <img
              src={uploadedLeftLogo}
              alt="বাম লোগো"
              onLoad={() => setSigImgTick((n) => n + 1)}
              style={{
                width: `${logoSize}px`,
                height: `${logoSize}px`,
                objectFit: registerLogoFit,
                display: 'block',
              }}
            />
          )}
        </div>
        <div style={{ flex: 1, textAlign: 'center', minWidth: 0 }}>
          {centerContent}
        </div>
        <div
          style={{
            width: `${logoSize}px`,
            height: `${logoSize}px`,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {uploadedRightLogo && (
            <img
              src={uploadedRightLogo}
              alt="ডান লোগো"
              onLoad={() => setSigImgTick((n) => n + 1)}
              style={{
                width: `${logoSize}px`,
                height: `${logoSize}px`,
                objectFit: registerLogoFit,
                display: 'block',
              }}
            />
          )}
        </div>
      </div>
    );
  }

  function renderA4Header() {
    if (!appliedMeta) return null;
    return renderHeaderWithLogos(
      <>
        <div
          style={{
            fontSize: orientation === 'portrait' ? '16px' : '17.5px',
            fontWeight: 'bold',
            lineHeight: 1.25,
          }}
        >
          গণপ্রজাতন্ত্রী বাংলাদেশ সরকার
        </div>
        <div
          style={{
            fontSize: orientation === 'portrait' ? '14px' : '15px',
            fontWeight: 'bold',
            lineHeight: 1.25,
          }}
        >
          {settings.officeSubtitle || 'উপজেলা খাদ্য নিয়ন্ত্রকের কার্যালয়'},{' '}
          {settings.officeTitle || 'উজিরপুর, বরিশাল'}।
        </div>
        <div
          style={{
            fontSize: orientation === 'portrait' ? '15px' : '16.5px',
            fontWeight: 'bold',
            marginTop: '1px',
            lineHeight: 1.25,
          }}
        >
          চালান রেজিস্টার —{' '}
          {activeMode === 'grain'
            ? appliedMeta.category === 'সকল'
              ? 'খাদ্যশস্য'
              : appliedMeta.category
            : appliedMeta.category === 'সকল'
              ? 'লাইসেন্স ও অন্যান্য'
              : appliedMeta.category}
        </div>
        <div
          style={{
            fontSize: orientation === 'portrait' ? '12.5px' : '13.5px',
            marginTop: '1px',
          }}
        >
          তারিখ: {toBengaliDigits(showDate(appliedMeta.startISO))} হতে{' '}
          {toBengaliDigits(showDate(appliedMeta.endISO))} পর্যন্ত
          {appliedMeta.unionName !== 'সব ইউনিয়ন'
            ? ` · ইউনিয়ন: ${appliedMeta.unionName}`
            : ''}
        </div>
      </>
    );
  }

  function renderA4Footer(pageNumber: number, totalPages: number) {
    return (
      <div className="a4-page-footer">
        <div style={{ fontSize: '12px', color: '#334155' }}>
          পৃষ্ঠা {toBengaliDigits(pageNumber)} / {toBengaliDigits(totalPages)} ·
          প্রিন্ট: {toBengaliDigits(getTodayFormatted())}
        </div>

        <div style={{ textAlign: 'center', minWidth: '150px' }}>
          {signatureImage && (
            <img
              src={signatureImage}
              alt="স্বাক্ষর"
              onLoad={() => setSigImgTick((n) => n + 1)}
              style={{
                height: '32px',
                maxWidth: '130px',
                objectFit: 'contain',
                margin: '0 auto 2px auto',
                display: 'block',
              }}
            />
          )}
          <div
            style={{
              borderTop: signatureImage
                ? '1px solid #475569'
                : '1px dashed #64748b',
              paddingTop: '2px',
              fontSize: '12.5px',
              fontWeight: 'bold',
            }}
          >
            {officerName || signatureText}
          </div>
          {officerName && (
            <div style={{ fontSize: '11px', color: '#334155' }}>
              {signatureText}
            </div>
          )}
        </div>
      </div>
    );
  }

  function renderGrainA4Thead() {
    return (
      <tr>
        <th
          style={{
            width: grainWidths[0],
            textAlign: 'center',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          ক্রমিক
        </th>
        <th
          style={{
            width: grainWidths[1],
            textAlign: 'center',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          খাত, ডিলার ও ইউনিয়ন
        </th>
        <th
          style={{
            width: grainWidths[2],
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          প্রতিষ্ঠান ও বিবরণ
        </th>
        <th
          style={{
            width: grainWidths[3],
            textAlign: 'center',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          পরিমাণ ও দর
        </th>
        <th
          style={{
            width: grainWidths[4],
            textAlign: 'right',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          প্রাপ্য টাকা
        </th>
        <th
          style={{
            width: grainWidths[5],
            textAlign: 'center',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          চালান নং ও তারিখ
        </th>
        <th
          style={{
            width: grainWidths[6],
            textAlign: 'right',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          জমাকৃত টাকা
        </th>
        <th
          style={{
            width: grainWidths[7],
            textAlign: 'right',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          গরমিল
        </th>
        <th
          style={{
            width: grainWidths[8],
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          মন্তব্য
        </th>
        {customCols.map((col, cIdx) => (
          <th
            key={col.id}
            style={{
              width: grainWidths[9 + cIdx],
              textAlign: 'center',
              fontSize: theadFontPx,
              padding: cellPad,
              ...cellWrapStyle,
            }}
          >
            {col.label}
          </th>
        ))}
        <th
          style={{
            width: grainWidths[9 + customCols.length],
            textAlign: 'center',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          ডিও নং ও তারিখ
        </th>
        <th
          style={{
            width: grainWidths[10 + customCols.length],
            textAlign: 'center',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          স্বাক্ষর
        </th>
      </tr>
    );
  }

  function renderGrainA4Rows(units: FlatRegisterUnit[], forMeasure = false) {
    type SubUnit = Extract<FlatRegisterUnit, { kind: 'sub' }>;
    const elements: ReactElement[] = [];
    let i = 0;

    while (i < units.length) {
      const unit = units[i];
      if (unit.kind === 'dateSummary') {
        const { dateSummary, globalIndex } = unit;
        elements.push(
          <tr
            key={
              forMeasure
                ? `m-ds-${dateSummary.dateKey}-${globalIndex}`
                : `ds-${dateSummary.dateKey}-${globalIndex}`
            }
            data-measure-unit={forMeasure ? `ds-${globalIndex}` : undefined}
            style={{ backgroundColor: '#eef2f6' }}
          >
            <td
              colSpan={3}
              style={{
                textAlign: 'left',
                fontSize: compactDetailFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              <div style={{ fontWeight: 'bold' }}>
                তারিখ {toBengaliDigits(dateSummary.dateLabel)} এর যোগফল (
                {toBengaliDigits(dateSummary.totalChallanCount)}টি চালান)
              </div>
              <div style={{ fontSize: compactSubFontPx, marginTop: '1px' }}>
                মূল ({toBengaliDigits(dateSummary.mainCount)}টি):{' '}
                <strong>{fmtBnAmount(dateSummary.mainDeposited) || '০'}</strong> ·
                আয়কর ({toBengaliDigits(dateSummary.taxCount)}টি):{' '}
                <strong>{fmtBnAmount(dateSummary.taxDeposited) || '০'}</strong>
                {(dateSummary.vatCount > 0 || dateSummary.vatDeposited > 0) && (
                  <>
                    {' '}
                    · ভ্যাট ({toBengaliDigits(dateSummary.vatCount)}টি):{' '}
                    <strong>{fmtBnAmount(dateSummary.vatDeposited) || '০'}</strong>
                  </>
                )}{' '}
                · উভয়ের মোট:{' '}
                <strong>{fmtBnAmount(dateSummary.combinedDeposited) || '০'}</strong>
              </div>
            </td>
            <td
              style={{
                textAlign: 'center',
                fontWeight: 'bold',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {fmtBnQty(dateSummary.qtyTotal)}
            </td>
            <td
              style={{
                textAlign: 'right',
                fontWeight: 'bold',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {fmtBnAmount(dateSummary.expectedTotal)}
            </td>
            <td
              style={{
                textAlign: 'center',
                fontWeight: 'bold',
                fontSize: compactSubFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              উভয়ের মোট
            </td>
            <td
              style={{
                textAlign: 'right',
                fontWeight: 'bold',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {fmtBnAmount(dateSummary.combinedDeposited)}
            </td>
            <td
              style={{
                textAlign: 'right',
                fontWeight: 'bold',
                fontSize: cellFontPx,
                whiteSpace: 'pre-line',
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {dateSummary.gormilText}
            </td>
            <td
              colSpan={3 + customCols.length}
              style={{
                fontSize: compactSubFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              মূল: {fmtBnAmount(dateSummary.mainDeposited) || '০'} + আয়কর:{' '}
              {fmtBnAmount(dateSummary.taxDeposited) || '০'}
              {(dateSummary.vatCount > 0 || dateSummary.vatDeposited > 0) &&
                ` + ভ্যাট: ${fmtBnAmount(dateSummary.vatDeposited) || '০'}`}{' '}
              = {fmtBnAmount(dateSummary.combinedDeposited) || '০'} ৳
            </td>
          </tr>
        );
        i++;
        continue;
      }

      const run: SubUnit[] = [unit];
      while (
        i + run.length < units.length &&
        units[i + run.length].kind === 'sub' &&
        units[i + run.length].globalIndex === unit.globalIndex
      ) {
        run.push(units[i + run.length] as SubUnit);
      }

      const spanLen = run.length;
      const isContinuedFromPrevPage = run[0].subIdx > 0;
      const runSubs = run.map((u) => u.sub);

      run.forEach(({ row, globalIndex, subIdx, sub }, rIdx) => {
        elements.push(
          <tr
            key={forMeasure ? `m-${sub.key}` : sub.key}
            data-measure-unit={
              forMeasure ? `sub-${globalIndex}-${subIdx}` : undefined
            }
          >
            {rIdx === 0 && (
              <td
                rowSpan={spanLen}
                style={{
                  textAlign: 'center',
                  fontWeight: 'bold',
                  fontSize: cellFontPx,
                  padding: cellPad,
                  ...cellWrapStyle,
                }}
              >
                <div>{toBengaliDigits(globalIndex + 1)}</div>
                {isContinuedFromPrevPage && (
                  <div
                    style={{
                      fontSize: '9.5px',
                      fontWeight: 'normal',
                      color: '#475569',
                    }}
                  >
                    (চলমান)
                  </div>
                )}
              </td>
            )}
            {rIdx === 0 && (
              <td
                rowSpan={spanLen}
                style={{
                  textAlign: 'center',
                  fontSize: cellFontPx,
                  padding: cellPad,
                  ...cellWrapStyle,
                }}
              >
                {(row.category || run[0].allSubs[0]?.khatLabel) && (
                  <div
                    style={{
                      fontSize: compactSubFontPx,
                      fontWeight: 'bold',
                      color: '#334155',
                      marginBottom: '1px',
                    }}
                  >
                    {row.category || run[0].allSubs[0]?.khatLabel}
                  </div>
                )}
                <div style={{ fontWeight: 'bold' }}>{row.dealerName || '—'}</div>
                {row.unionName && (
                  <div style={{ fontSize: compactSubFontPx }}>{row.unionName}</div>
                )}
              </td>
            )}
            <td
              style={{
                fontSize: compactDetailFontPx,
                padding: cellPad,
                ...longTextCellStyle,
              }}
            >
              <div>{sub.orgDesc}</div>
              {sub.khatLabel && (
                <div
                  style={{
                    fontSize: compactSubFontPx,
                    fontWeight: 'bold',
                    color: '#334155',
                    marginTop: '1px',
                  }}
                >
                  খাত: {sub.khatLabel}
                </div>
              )}
              {sub.new37Code && (
                <div
                  style={{
                    fontSize: compactSubFontPx,
                    fontWeight: 'bold',
                    marginTop: '1px',
                    overflowWrap: 'anywhere',
                  }}
                >
                  কোড: {toBengaliDigits(sub.new37Code)}
                </div>
              )}
            </td>
            <td
              style={{
                textAlign: 'center',
                whiteSpace: 'pre-line',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {sub.qtyRateText}
            </td>
            <td
              style={{
                textAlign: 'right',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {fmtBnAmount(sub.expectedNum)}
            </td>
            <td
              style={{
                textAlign: 'center',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              <div>{toBengaliDigits(sub.challanNo)}</div>
              {sub.challanDate && (
                <div style={{ fontSize: compactSubFontPx }}>
                  {toBengaliDigits(sub.challanDate)}
                </div>
              )}
            </td>
            <td
              style={{
                textAlign: 'right',
                fontWeight: 'bold',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {fmtBnAmount(sub.depositedNum)}
            </td>
            <td
              style={{
                textAlign: 'right',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {sub.gormilText}
            </td>
            <td
              style={{
                fontSize: compactDetailFontPx,
                whiteSpace: 'pre-line',
                padding: cellPad,
                ...longTextCellStyle,
              }}
            >
              {sub.comment}
            </td>
            {customCols.map((col) => (
              <td
                key={`${sub.key}-${col.id}`}
                style={{
                  textAlign: 'center',
                  fontSize: cellFontPx,
                  padding: cellPad,
                  ...cellWrapStyle,
                }}
              >
                {toBengaliDigits(
                  sub.customFields?.[col.id] ??
                    (subIdx === 0 ? row.customFields?.[col.id] : '') ??
                    ''
                )}
              </td>
            ))}
            {rIdx === 0 && (
              <td
                rowSpan={spanLen}
                style={{
                  textAlign: 'center',
                  fontSize: cellFontPx,
                  padding: cellPad,
                  ...cellWrapStyle,
                }}
              >
                {row.doNo ? (
                  <div>
                    <div style={{ fontWeight: 'bold' }}>
                      {toBengaliDigits(row.doNo)}
                    </div>
                    {row.doIssueDate && (
                      <div style={{ fontSize: compactSubFontPx }}>
                        {toBengaliDigits(showDate(row.doIssueDate))}
                      </div>
                    )}
                  </div>
                ) : (
                  ''
                )}
              </td>
            )}
            {rIdx === 0 && (
              <td
                rowSpan={spanLen}
                style={{
                  textAlign: 'center',
                  verticalAlign: 'middle',
                  fontSize: compactSubFontPx,
                  padding: cellPad,
                  ...cellWrapStyle,
                }}
              >
                {renderGroupSignatureCell(runSubs)}
              </td>
            )}
          </tr>
        );
      });

      i += run.length;
    }

    return elements;
  }

  function renderGrainA4TotalsRow(includeMeasureRef = false) {
    if (!report || sortedReportRows.length === 0) return null;
    return (
      <tr
        ref={includeMeasureRef ? measureTotalsRef : undefined}
        style={{ backgroundColor: '#f1f5f9' }}
      >
        <th
          colSpan={3}
          style={{
            textAlign: 'right',
            fontWeight: 'bold',
            fontSize: compactDetailFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          <div>
            সর্বমোট ({toBengaliDigits(reportBreakdown.totalChallans)}টি চালান)
          </div>
          <div style={{ fontSize: compactSubFontPx, fontWeight: 'normal' }}>
            মূল ({toBengaliDigits(reportBreakdown.mainCount)}টি):{' '}
            <strong>{fmtBnAmount(registerTotals.mainTotal) || '০'}</strong> ·
            আয়কর ({toBengaliDigits(reportBreakdown.taxCount)}টি):{' '}
            <strong>{fmtBnAmount(registerTotals.taxTotal) || '০'}</strong>
            {reportBreakdown.vatCount > 0 || registerTotals.vatTotal > 0
              ? ` · ভ্যাট (${toBengaliDigits(reportBreakdown.vatCount)}টি): ${fmtBnAmount(registerTotals.vatTotal) || '০'}`
              : ''}
          </div>
        </th>
        <th
          style={{
            textAlign: 'center',
            fontWeight: 'bold',
            fontSize: cellFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          {fmtBnQty(registerTotals.qtyTotal)}
        </th>
        <th
          style={{
            textAlign: 'right',
            fontWeight: 'bold',
            fontSize: cellFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          {fmtBnAmount(registerTotals.expectedTotal)}
        </th>
        <th
          style={{
            textAlign: 'center',
            fontWeight: 'bold',
            fontSize: compactSubFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          উভয়ের মোট
        </th>
        <th
          style={{
            textAlign: 'right',
            fontWeight: 'bold',
            fontSize: cellFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          {fmtBnAmount(registerTotals.depositedTotal)}
        </th>
        <th
          style={{
            textAlign: 'right',
            fontWeight: 'bold',
            fontSize: cellFontPx,
            whiteSpace: 'pre-line',
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          {registerTotals.gormilText}
        </th>
        <th style={{ padding: cellPad }} />
        {customCols.map((col) => (
          <th key={`foot-${col.id}`} style={{ padding: cellPad }} />
        ))}
        <th style={{ padding: cellPad }} />
        <th style={{ padding: cellPad }} />
      </tr>
    );
  }

  function renderLicenseA4Thead() {
    return (
      <tr>
        <th
          style={{
            width: licenseWidths[0],
            textAlign: 'center',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          ক্রমিক
        </th>
        <th
          style={{
            width: licenseWidths[1],
            textAlign: 'center',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          খাত, লাইসেন্সধারী ও ঠিকানা
        </th>
        <th
          style={{
            width: licenseWidths[2],
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          প্রতিষ্ঠান ও বিবরণ
        </th>
        <th
          style={{
            width: licenseWidths[3],
            textAlign: 'center',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          চালান নং ও তারিখ
        </th>
        <th
          style={{
            width: licenseWidths[4],
            textAlign: 'right',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          সরকারি মূল্য
        </th>
        <th
          style={{
            width: licenseWidths[5],
            textAlign: 'right',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          জমাকৃত টাকা
        </th>
        <th
          style={{
            width: licenseWidths[6],
            textAlign: 'right',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          গরমিল
        </th>
        <th
          style={{
            width: licenseWidths[7],
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          মন্তব্য
        </th>
        {customCols.map((col, cIdx) => (
          <th
            key={col.id}
            style={{
              width: licenseWidths[8 + cIdx],
              textAlign: 'center',
              fontSize: theadFontPx,
              padding: cellPad,
              ...cellWrapStyle,
            }}
          >
            {col.label}
          </th>
        ))}
        {showLicenseDoColumn && (
          <th
            style={{
              width: licenseWidths[8 + customCols.length],
              textAlign: 'center',
              fontSize: theadFontPx,
              padding: cellPad,
              ...cellWrapStyle,
            }}
          >
            ডিও নং ও তারিখ
          </th>
        )}
        <th
          style={{
            width:
              licenseWidths[
                8 + customCols.length + (showLicenseDoColumn ? 1 : 0)
              ],
            textAlign: 'center',
            fontSize: theadFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          স্বাক্ষর
        </th>
      </tr>
    );
  }

  function renderLicenseA4Rows(units: FlatRegisterUnit[], forMeasure = false) {
    type SubUnit = Extract<FlatRegisterUnit, { kind: 'sub' }>;
    const elements: ReactElement[] = [];
    let i = 0;

    while (i < units.length) {
      const unit = units[i];
      if (unit.kind === 'dateSummary') {
        const { dateSummary, globalIndex } = unit;
        elements.push(
          <tr
            key={
              forMeasure
                ? `ml-ds-${dateSummary.dateKey}-${globalIndex}`
                : `l-ds-${dateSummary.dateKey}-${globalIndex}`
            }
            data-measure-unit={forMeasure ? `ds-${globalIndex}` : undefined}
            style={{ backgroundColor: '#eef2f6' }}
          >
            <td
              colSpan={3}
              style={{
                textAlign: 'left',
                fontSize: compactDetailFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              <div style={{ fontWeight: 'bold' }}>
                তারিখ {toBengaliDigits(dateSummary.dateLabel)} এর যোগফল (
                {toBengaliDigits(dateSummary.totalChallanCount)}টি চালান)
              </div>
              <div style={{ fontSize: compactSubFontPx, marginTop: '1px' }}>
                মূল ({toBengaliDigits(dateSummary.mainCount)}টি):{' '}
                <strong>{fmtBnAmount(dateSummary.mainDeposited) || '০'}</strong> ·
                আয়কর ({toBengaliDigits(dateSummary.taxCount)}টি):{' '}
                <strong>{fmtBnAmount(dateSummary.taxDeposited) || '০'}</strong>
                {(dateSummary.vatCount > 0 || dateSummary.vatDeposited > 0) && (
                  <>
                    {' '}
                    · ভ্যাট ({toBengaliDigits(dateSummary.vatCount)}টি):{' '}
                    <strong>{fmtBnAmount(dateSummary.vatDeposited) || '০'}</strong>
                  </>
                )}{' '}
                · মোট:{' '}
                <strong>{fmtBnAmount(dateSummary.combinedDeposited) || '০'}</strong>
              </div>
            </td>
            <td
              style={{
                textAlign: 'center',
                fontWeight: 'bold',
                fontSize: compactSubFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              উভয়ের মোট
            </td>
            <td
              style={{
                textAlign: 'right',
                fontWeight: 'bold',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {fmtBnAmount(dateSummary.expectedTotal)}
            </td>
            <td
              style={{
                textAlign: 'right',
                fontWeight: 'bold',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {fmtBnAmount(dateSummary.combinedDeposited)}
            </td>
            <td
              style={{
                textAlign: 'right',
                fontWeight: 'bold',
                fontSize: cellFontPx,
                whiteSpace: 'pre-line',
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {dateSummary.gormilText}
            </td>
            <td
              colSpan={2 + customCols.length + (showLicenseDoColumn ? 1 : 0)}
              style={{
                fontSize: compactSubFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              মূল: {fmtBnAmount(dateSummary.mainDeposited) || '০'} + আয়কর:{' '}
              {fmtBnAmount(dateSummary.taxDeposited) || '০'}
              {(dateSummary.vatCount > 0 || dateSummary.vatDeposited > 0) &&
                ` + ভ্যাট: ${fmtBnAmount(dateSummary.vatDeposited) || '০'}`}{' '}
              = {fmtBnAmount(dateSummary.combinedDeposited) || '০'} ৳
            </td>
          </tr>
        );
        i++;
        continue;
      }

      const run: SubUnit[] = [unit];
      while (
        i + run.length < units.length &&
        units[i + run.length].kind === 'sub' &&
        units[i + run.length].globalIndex === unit.globalIndex
      ) {
        run.push(units[i + run.length] as SubUnit);
      }

      const spanLen = run.length;
      const isContinuedFromPrevPage = run[0].subIdx > 0;
      const runSubs = run.map((u) => u.sub);

      run.forEach(({ row, globalIndex, subIdx, sub }, rIdx) => {
        elements.push(
          <tr
            key={forMeasure ? `ml-${sub.key}` : sub.key}
            data-measure-unit={
              forMeasure ? `sub-${globalIndex}-${subIdx}` : undefined
            }
          >
            {rIdx === 0 && (
              <td
                rowSpan={spanLen}
                style={{
                  textAlign: 'center',
                  fontWeight: 'bold',
                  fontSize: cellFontPx,
                  padding: cellPad,
                  ...cellWrapStyle,
                }}
              >
                <div>{toBengaliDigits(globalIndex + 1)}</div>
                {isContinuedFromPrevPage && (
                  <div
                    style={{
                      fontSize: '9.5px',
                      fontWeight: 'normal',
                      color: '#475569',
                    }}
                  >
                    (চলমান)
                  </div>
                )}
              </td>
            )}
            {rIdx === 0 && (
              <td
                rowSpan={spanLen}
                style={{
                  textAlign: 'center',
                  fontSize: cellFontPx,
                  padding: cellPad,
                  ...cellWrapStyle,
                }}
              >
                {row.category && (
                  <div
                    style={{
                      fontSize: compactSubFontPx,
                      fontWeight: 'bold',
                      color: '#334155',
                      marginBottom: '1px',
                    }}
                  >
                    {row.category}
                    {row.licenseActionType ? ` (${row.licenseActionType})` : ''}
                  </div>
                )}
                <div style={{ fontWeight: 'bold' }}>{row.dealerName || '—'}</div>
                {row.unionName && (
                  <div style={{ fontSize: compactSubFontPx }}>{row.unionName}</div>
                )}
                {row.licenseNo && (
                  <div style={{ fontSize: compactSubFontPx }}>
                    লাইঃ {toBengaliDigits(row.licenseNo)}
                  </div>
                )}
              </td>
            )}
            <td
              style={{
                fontSize: compactDetailFontPx,
                padding: cellPad,
                ...longTextCellStyle,
              }}
            >
              <div>{sub.orgDesc}</div>
              {sub.khatLabel && (
                <div
                  style={{
                    fontSize: compactSubFontPx,
                    fontWeight: 'bold',
                    color: '#334155',
                    marginTop: '1px',
                  }}
                >
                  খাত: {sub.khatLabel}
                </div>
              )}
              {sub.new37Code && (
                <div
                  style={{
                    fontSize: compactSubFontPx,
                    fontWeight: 'bold',
                    marginTop: '1px',
                    overflowWrap: 'anywhere',
                  }}
                >
                  কোড: {toBengaliDigits(sub.new37Code)}
                </div>
              )}
            </td>
            <td
              style={{
                textAlign: 'center',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              <div>{toBengaliDigits(sub.challanNo)}</div>
              {sub.challanDate && (
                <div style={{ fontSize: compactSubFontPx }}>
                  {toBengaliDigits(sub.challanDate)}
                </div>
              )}
            </td>
            <td
              style={{
                textAlign: 'right',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {fmtBnAmount(sub.expectedNum)}
            </td>
            <td
              style={{
                textAlign: 'right',
                fontWeight: 'bold',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {fmtBnAmount(sub.depositedNum)}
            </td>
            <td
              style={{
                textAlign: 'right',
                fontSize: cellFontPx,
                padding: cellPad,
                ...cellWrapStyle,
              }}
            >
              {sub.gormilText}
            </td>
            <td
              style={{
                fontSize: compactDetailFontPx,
                whiteSpace: 'pre-line',
                padding: cellPad,
                ...longTextCellStyle,
              }}
            >
              {sub.comment}
            </td>
            {customCols.map((col) => (
              <td
                key={`${sub.key}-${col.id}`}
                style={{
                  textAlign: 'center',
                  fontSize: cellFontPx,
                  padding: cellPad,
                  ...cellWrapStyle,
                }}
              >
                {toBengaliDigits(
                  sub.customFields?.[col.id] ??
                    (subIdx === 0 ? row.customFields?.[col.id] : '') ??
                    ''
                )}
              </td>
            ))}
            {showLicenseDoColumn && rIdx === 0 && (
              <td
                rowSpan={spanLen}
                style={{
                  textAlign: 'center',
                  fontSize: cellFontPx,
                  padding: cellPad,
                  ...cellWrapStyle,
                }}
              >
                {row.doNo ? (
                  <div>
                    <div style={{ fontWeight: 'bold' }}>
                      {toBengaliDigits(row.doNo)}
                    </div>
                    {row.doIssueDate && (
                      <div style={{ fontSize: compactSubFontPx }}>
                        {toBengaliDigits(showDate(row.doIssueDate))}
                      </div>
                    )}
                  </div>
                ) : (
                  ''
                )}
              </td>
            )}
            {rIdx === 0 && (
              <td
                rowSpan={spanLen}
                style={{
                  textAlign: 'center',
                  verticalAlign: 'middle',
                  fontSize: compactSubFontPx,
                  padding: cellPad,
                  ...cellWrapStyle,
                }}
              >
                {renderGroupSignatureCell(runSubs)}
              </td>
            )}
          </tr>
        );
      });

      i += run.length;
    }

    return elements;
  }

  function renderLicenseA4TotalsRow(includeMeasureRef = false) {
    if (!report || sortedReportRows.length === 0) return null;
    return (
      <tr
        ref={includeMeasureRef ? measureTotalsRef : undefined}
        style={{ backgroundColor: '#f1f5f9' }}
      >
        <th
          colSpan={4}
          style={{
            textAlign: 'right',
            fontWeight: 'bold',
            fontSize: compactDetailFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          <div>
            সর্বমোট ({toBengaliDigits(reportBreakdown.totalChallans)}টি চালান)
          </div>
          <div style={{ fontSize: compactSubFontPx, fontWeight: 'normal' }}>
            মূল ({toBengaliDigits(reportBreakdown.mainCount)}টি):{' '}
            <strong>{fmtBnAmount(registerTotals.mainTotal) || '০'}</strong> ·
            আয়কর ({toBengaliDigits(reportBreakdown.taxCount)}টি):{' '}
            <strong>{fmtBnAmount(registerTotals.taxTotal) || '০'}</strong> ·
            ভ্যাট ({toBengaliDigits(reportBreakdown.vatCount)}টি):{' '}
            <strong>{fmtBnAmount(registerTotals.vatTotal) || '০'}</strong>
          </div>
        </th>
        <th
          style={{
            textAlign: 'right',
            fontWeight: 'bold',
            fontSize: cellFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          {fmtBnAmount(registerTotals.expectedTotal)}
        </th>
        <th
          style={{
            textAlign: 'right',
            fontWeight: 'bold',
            fontSize: cellFontPx,
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          {fmtBnAmount(registerTotals.depositedTotal)}
        </th>
        <th
          style={{
            textAlign: 'right',
            fontWeight: 'bold',
            fontSize: cellFontPx,
            whiteSpace: 'pre-line',
            padding: cellPad,
            ...cellWrapStyle,
          }}
        >
          {registerTotals.gormilText}
        </th>
        <th style={{ padding: cellPad }} />
        {customCols.map((col) => (
          <th key={`foot-${col.id}`} style={{ padding: cellPad }} />
        ))}
        {showLicenseDoColumn && <th style={{ padding: cellPad }} />}
        <th style={{ padding: cellPad }} />
      </tr>
    );
  }

  return (
    <div
      className="space-y-4 pb-20 print:pb-0 print:space-y-0"
      onTouchStart={handleSwipeStart}
      onTouchEnd={handleSwipeEnd}
    >
      {/* Dynamic Print Page Orientation Rule */}
      <style>{`@media print { @page { size: A4 ${orientation}; margin: 5mm 6mm; } }`}</style>

      {/* Compact Single-Row Controls */}
      <section className="no-print rounded-2xl border border-slate-200 bg-white p-2.5 sm:p-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1 w-full sm:w-auto">
            <button
              type="button"
              onClick={() => switchRegisterType('grain')}
              className={`inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg px-3 py-1 text-xs font-bold transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                registerType === 'grain'
                  ? 'bg-rose-600 text-white shadow-xs'
                  : 'text-slate-700 hover:bg-white'
              }`}
            >
              <Wheat className="h-3.5 w-3.5" />
              খাদ্যশস্য
            </button>
            <button
              type="button"
              onClick={() => switchRegisterType('license')}
              className={`inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg px-3 py-1 text-xs font-bold transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                registerType === 'license'
                  ? 'bg-teal-700 text-white shadow-xs'
                  : 'text-slate-700 hover:bg-white'
              }`}
            >
              <FileBadge2 className="h-3.5 w-3.5" />
              লাইসেন্স
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1 rounded-xl bg-slate-100 p-1">
            <button
              type="button"
              onClick={() => applyPreset('today')}
              className={`rounded-lg px-2 py-1 text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer ${
                datePreset === 'today'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-700 hover:bg-white'
              }`}
            >
              আজ
            </button>
            <button
              type="button"
              onClick={() => applyPreset('thisMonth')}
              className={`rounded-lg px-2 py-1 text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer ${
                datePreset === 'thisMonth'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-700 hover:bg-white'
              }`}
            >
              এই মাস
            </button>
            <button
              type="button"
              onClick={() => applyPreset('lastMonth')}
              className={`rounded-lg px-2 py-1 text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer ${
                datePreset === 'lastMonth'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-700 hover:bg-white'
              }`}
            >
              গত মাস
            </button>
            <button
              type="button"
              onClick={() => applyPreset('all')}
              className={`rounded-lg px-2 py-1 text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer ${
                datePreset === 'all'
                  ? 'bg-teal-700 text-white shadow-xs'
                  : 'text-slate-700 hover:bg-white'
              }`}
            >
              সব তারিখ
            </button>
            {statusText && (
              <span className="px-1.5 text-[11px] font-bold text-rose-700 tabular-nums whitespace-nowrap">
                {statusText}
              </span>
            )}
          </div>
        </div>

        {/* Single-Row Symbolic Filter Bar */}
        <div className="flex flex-nowrap items-center gap-1 sm:gap-2">
          <div
            onClick={() => {
              const el = startDateInputRef.current;
              if (el && 'showPicker' in el && typeof el.showPicker === 'function') {
                try {
                  el.showPicker();
                } catch {
                  el.focus();
                }
              }
            }}
            title="শুরুর তারিখ"
            className="relative flex h-9 flex-1 min-w-0 items-center justify-center gap-1 rounded-xl border border-slate-300 bg-white px-1.5 text-[11px] font-bold text-slate-800 hover:border-slate-500 cursor-pointer"
          >
            <Calendar className="h-3.5 w-3.5 shrink-0 text-rose-700" />
            <span className="truncate tabular-nums">
              {datePreset === 'all' ? 'শুরু হতে' : formatShortChipDate(startDateIso)}
            </span>
            <input
              ref={startDateInputRef}
              id="reportStartDate"
              type="date"
              aria-label="শুরুর তারিখ"
              value={startDateIso}
              onChange={(e) => {
                const next = e.target.value;
                userSelectedDateRef.current = true;
                setDatePreset('custom');
                setStartDateIso(next);
                if (next && endDateIso && next <= endDateIso) {
                  void runReport({
                    startISO: next,
                    endISO: endDateIso,
                    allDates: false,
                  });
                }
              }}
              className="absolute inset-0 h-full w-full opacity-0 cursor-pointer"
            />
          </div>

          <div
            onClick={() => {
              const el = endDateInputRef.current;
              if (el && 'showPicker' in el && typeof el.showPicker === 'function') {
                try {
                  el.showPicker();
                } catch {
                  el.focus();
                }
              }
            }}
            title="শেষ তারিখ"
            className="relative flex h-9 flex-1 min-w-0 items-center justify-center gap-1 rounded-xl border border-slate-300 bg-white px-1.5 text-[11px] font-bold text-slate-800 hover:border-slate-500 cursor-pointer"
          >
            <Calendar className="h-3.5 w-3.5 shrink-0 text-teal-700" />
            <span className="truncate tabular-nums">
              {datePreset === 'all' ? 'সকল' : formatShortChipDate(endDateIso)}
            </span>
            <input
              ref={endDateInputRef}
              id="reportEndDate"
              type="date"
              aria-label="শেষ তারিখ"
              value={endDateIso}
              onChange={(e) => {
                const next = e.target.value;
                userSelectedDateRef.current = true;
                setDatePreset('custom');
                setEndDateIso(next);
                if (startDateIso && next && startDateIso <= next) {
                  void runReport({
                    startISO: startDateIso,
                    endISO: next,
                    allDates: false,
                  });
                }
              }}
              className="absolute inset-0 h-full w-full opacity-0 cursor-pointer"
            />
          </div>

          <select
            id="reportCategory"
            aria-label="খাত"
            value={category}
            onChange={(e) => {
              const next = e.target.value;
              setCategory(next);
              void runReport({ category: next });
            }}
            className="h-9 flex-1 min-w-0 rounded-xl border border-slate-300 bg-white px-1.5 text-[11px] font-bold text-slate-900 focus:border-slate-900 focus:outline-none truncate"
          >
            <option value="সকল">সকল খাত</option>
            {categoryOptions.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>

          {registerType === 'license' ? (
            <select
              id="reportActionType"
              aria-label="ধরণ"
              value={actionType}
              onChange={(e) => {
                const next = e.target.value;
                setActionType(next);
                void runReport({ actionType: next });
              }}
              className="h-9 flex-1 min-w-0 rounded-xl border border-slate-300 bg-white px-1.5 text-[11px] font-bold text-slate-900 focus:border-slate-900 focus:outline-none truncate"
            >
              <option value="সকল">সব ধরণ</option>
              <option value="নতুন">নতুন</option>
              <option value="নবায়ন">নবায়ন</option>
              <option value="জরিমানা">জরিমানা</option>
              <option value="অন্যান্য">অন্যান্য</option>
            </select>
          ) : (
            <select
              id="reportUnion"
              aria-label="ইউনিয়ন"
              value={unionName}
              onChange={(e) => {
                const next = e.target.value;
                setUnionName(next);
                void runReport({ unionName: next });
              }}
              className="h-9 flex-1 min-w-0 rounded-xl border border-slate-300 bg-white px-1.5 text-[11px] font-bold text-slate-900 focus:border-slate-900 focus:outline-none truncate"
            >
              <option value="সব ইউনিয়ন">সব ইউনিয়ন</option>
              {unions.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            disabled={loading}
            onClick={() => void runReport()}
            title="সার্চ / রিপোর্ট দেখুন"
            aria-label="সার্চ"
            className="inline-flex h-9 w-9 sm:w-11 shrink-0 items-center justify-center rounded-xl bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-60 cursor-pointer"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Search className="h-4 w-4" />
            )}
          </button>
        </div>
      </section>

      {/* Helpful Empty-State Actions */}
      {report && appliedMeta && report.rows.length === 0 && (
        <section className="no-print rounded-2xl border border-amber-200 bg-amber-50 p-4 text-center space-y-2.5">
          <div className="text-xs font-bold text-amber-950">
            {(report.totalInGroup ?? 0) > 0
              ? `এই ফিল্টারে কোনো ${
                  activeMode === 'grain' ? 'খাদ্যশস্য' : 'লাইসেন্স'
                } চালান নেই, তবে মোট ${toBengaliDigits(
                  report.totalInGroup ?? 0
                )}টি চালান সংরক্ষিত আছে।`
              : `এই সময়ে কোনো ${
                  activeMode === 'grain' ? 'খাদ্যশস্য' : 'লাইসেন্স বা অন্যান্য'
                } চালান পাওয়া যায়নি।`}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {(report.totalInGroup ?? 0) > 0 && (
              <button
                type="button"
                onClick={() => {
                  setCategory('সকল');
                  setActionType('সকল');
                  setUnionName('সব ইউনিয়ন');
                  userSelectedDateRef.current = true;
                  setDatePreset('all');
                  setStartDateIso('2020-01-01');
                  const today = getTodayIso();
                  setEndDateIso(today);
                  void runReport({
                    category: 'সকল',
                    actionType: 'সকল',
                    unionName: 'সব ইউনিয়ন',
                    startISO: '2020-01-01',
                    endISO: today,
                    allDates: true,
                  });
                }}
                className="inline-flex min-h-[42px] items-center gap-1.5 rounded-xl bg-teal-700 px-4 py-2 text-xs font-bold text-white hover:bg-teal-800 whitespace-nowrap cursor-pointer"
              >
                সব তারিখের {toBengaliDigits(report.totalInGroup ?? 0)}টি চালান দেখুন
              </button>
            )}
            {onSyncSheet && (
              <button
                type="button"
                disabled={syncing}
                onClick={() => void onSyncSheet()}
                className="inline-flex min-h-[42px] items-center gap-1.5 rounded-xl border border-amber-300 bg-white px-4 py-2 text-xs font-bold text-slate-800 hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap cursor-pointer"
              >
                <RefreshCw
                  className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`}
                />
                শিট থেকে সিঙ্ক করুন
              </button>
            )}
          </div>
        </section>
      )}

      {/* Off-Screen DOM Measurement Sheet (Excluded from Print & PDF) */}
      {report && appliedMeta && (
        <div className="a4-pdf-staging no-print" aria-hidden="true">
          <div
            ref={measurePageRef}
            className={`a4-sheet-page a4-register-page font-nikosh ${
              orientation === 'portrait'
                ? 'a4-page-portrait'
                : 'a4-page-landscape'
            }`}
          >
            <div className="a4-page-content">
              <div ref={measureHeaderRef}>{renderA4Header()}</div>
              {activeMode === 'grain' ? (
                <table
                  style={{
                    width: '100%',
                    tableLayout: 'fixed',
                    borderCollapse: 'collapse',
                  }}
                >
                  <thead ref={measureTheadRef}>{renderGrainA4Thead()}</thead>
                  <tbody ref={measureTbodyRef}>
                    {renderGrainA4Rows(allFlatUnits, true)}
                    {renderGrainA4TotalsRow(true)}
                  </tbody>
                </table>
              ) : (
                <table
                  style={{
                    width: '100%',
                    tableLayout: 'fixed',
                    borderCollapse: 'collapse',
                  }}
                >
                  <thead ref={measureTheadRef}>{renderLicenseA4Thead()}</thead>
                  <tbody ref={measureTbodyRef}>
                    {renderLicenseA4Rows(allFlatUnits, true)}
                    {renderLicenseA4TotalsRow(true)}
                  </tbody>
                </table>
              )}
            </div>
            <div ref={measureFooterRef}>
              {renderA4Footer(
                1,
                Math.max(
                  1,
                  (settings.showRegisterCoverPage !== false ? 1 : 0) +
                    pages.length +
                    topSheetPages.length +
                    (settings.showAnnualTopSheet !== false &&
                    annualBookSummary.categories.length > 0
                      ? 1
                      : 0)
                )
              )}
            </div>
          </div>
        </div>
      )}

      {/* Visible A4 Register Preview Directly Below Filters at 39% Default Zoom */}
      {report && appliedMeta && (
        <A4FitPreview
          orientation={orientation}
          defaultScale={0.39}
          scale={previewScale}
          hideZoomControls
          onScaleChange={setPreviewScale}
          onResolvedScale={(s) => {
            activeScaleRef.current = s;
          }}
          leftSlot={
            <div className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 tabular-nums shadow-2xs">
              <span>{activeMode === 'grain' ? 'খাদ্যশস্য' : 'লাইসেন্স'}</span>
              <span aria-hidden="true">·</span>
              <span className="text-slate-900">
                মোট চালান: {toBengaliDigits(reportBreakdown.totalChallans)}টি
              </span>
              <span className="font-semibold text-slate-600">
                (মূল: {toBengaliDigits(reportBreakdown.mainCount)} · আয়কর:{' '}
                {toBengaliDigits(reportBreakdown.taxCount)} · ভ্যাট:{' '}
                {toBengaliDigits(reportBreakdown.vatCount)})
              </span>
              {registerTotals.depositedTotal > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-rose-700">
                    মোট {fmtBnAmount(registerTotals.depositedTotal)} ৳
                  </span>
                </>
              )}
            </div>
          }
        >
          <div
            id="challanReportPrintArea"
            ref={printAreaRef}
            className="font-nikosh"
          >
            {(() => {
              const showCover = settings.showRegisterCoverPage !== false;
              const showAnnualSheet =
                settings.showAnnualTopSheet !== false &&
                annualBookSummary.categories.length > 0;
              const coverCount = showCover ? 1 : 0;
              const annualCount = showAnnualSheet ? 1 : 0;
              const totalDocPages =
                coverCount + pages.length + topSheetPages.length + annualCount;

              const barColors = [
                '#9f1239',
                '#0f766e',
                '#1d4ed8',
                '#b45309',
                '#4338ca',
                '#334155',
              ];
              const topCatsForChart = annualBookSummary.categories.slice(0, 6);
              const maxCatAmt = Math.max(
                1,
                ...topCatsForChart.map((c) => c.combinedAmount)
              );
              const maxMonthAmt = Math.max(
                1,
                ...annualBookSummary.months.map((m) => m.combinedAmount)
              );

              return (
                <>
                  {/* PAGE 1: REGISTER BOOK COVER PAGE + GRAPHICAL FULL-YEAR SUMMARY */}
                  {showCover && (
                    <div
                      key="a4-cover-page"
                      className={`a4-sheet-page a4-register-page font-nikosh ${
                        orientation === 'portrait'
                          ? 'a4-page-portrait'
                          : 'a4-page-landscape'
                      }`}
                    >
                      <div
                        className="a4-page-content"
                        style={{
                          border: '2px solid #0f172a',
                          padding: orientation === 'portrait' ? '14px' : '10px 14px',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          backgroundColor: '#ffffff',
                          boxSizing: 'border-box',
                        }}
                      >
                        <div
                          style={{
                            border: '1px solid #94a3b8',
                            padding:
                              orientation === 'portrait' ? '14px 16px' : '10px 14px',
                            flex: 1,
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: 'space-between',
                            gap: orientation === 'portrait' ? '12px' : '8px',
                          }}
                        >
                          {/* Cover Top Header + Uploaded Left/Right Logos */}
                          <div>
                            {renderHeaderWithLogos(
                              <>
                                <div
                                  style={{
                                    fontSize:
                                      orientation === 'portrait' ? '17px' : '16px',
                                    fontWeight: 'bold',
                                    color: '#0f172a',
                                    lineHeight: 1.25,
                                  }}
                                >
                                  গণপ্রজাতন্ত্রী বাংলাদেশ সরকার
                                </div>
                                <div
                                  style={{
                                    fontSize:
                                      orientation === 'portrait' ? '14px' : '13.5px',
                                    fontWeight: 'bold',
                                    color: '#334155',
                                    lineHeight: 1.25,
                                  }}
                                >
                                  {settings.coverDirectorateText?.trim() ||
                                    'খাদ্য অধিদপ্তর · খাদ্য মন্ত্রণালয়'}
                                </div>
                                <div
                                  style={{
                                    fontSize:
                                      orientation === 'portrait' ? '15.5px' : '14.5px',
                                    fontWeight: 'bold',
                                    color: '#0f172a',
                                    marginTop: '2px',
                                    lineHeight: 1.25,
                                  }}
                                >
                                  {settings.officeSubtitle ||
                                    'উপজেলা খাদ্য নিয়ন্ত্রকের কার্যালয়'}
                                  , {settings.officeTitle || 'উজিরপুর, বরিশাল'}।
                                </div>
                              </>,
                              coverLogoPx,
                              orientation === 'portrait' ? '10px' : '6px'
                            )}

                            {/* Book Title Plaque */}
                            <div
                              style={{
                                borderTop: '2px solid #0f172a',
                                borderBottom: '2px solid #0f172a',
                                backgroundColor: '#f8fafc',
                                padding:
                                  orientation === 'portrait'
                                    ? '12px 14px'
                                    : '8px 12px',
                                textAlign: 'center',
                                marginTop: '4px',
                                WebkitPrintColorAdjust: 'exact',
                                printColorAdjust: 'exact',
                              }}
                            >
                              <div
                                style={{
                                  fontSize:
                                    orientation === 'portrait' ? '22px' : '20px',
                                  fontWeight: 'bold',
                                  color: '#881337',
                                  lineHeight: 1.25,
                                }}
                              >
                                {settings.coverBookTitle?.trim() ||
                                  'চালান ও রাজস্ব আদায় রেজিস্টার'}
                              </div>
                              <div
                                style={{
                                  fontSize:
                                    orientation === 'portrait' ? '13.5px' : '13px',
                                  color: '#1e293b',
                                  fontWeight: 'bold',
                                  marginTop: '3px',
                                }}
                              >
                                {activeMode === 'grain'
                                  ? 'খাদ্যশস্য বিভাগ'
                                  : 'লাইসেন্স ও অন্যান্য বিভাগ'}{' '}
                                ·{' '}
                                {appliedMeta.category === 'সকল'
                                  ? 'সকল খাত'
                                  : appliedMeta.category}
                                {appliedMeta.unionName !== 'সব ইউনিয়ন'
                                  ? ` · ইউনিয়ন: ${appliedMeta.unionName}`
                                  : ''}
                              </div>
                              <div
                                style={{
                                  fontSize:
                                    orientation === 'portrait' ? '12.5px' : '12px',
                                  color: '#475569',
                                  marginTop: '2px',
                                }}
                              >
                                {settings.coverBookSubtitle?.trim() ||
                                  'খাদ্যশস্য, ওএমএস, খাদ্যবান্ধব ও লাইসেন্স খাতভিত্তিক পূর্ণাঙ্গ হিসাব'}
                              </div>
                            </div>

                            {/* Book Period Metadata Strip */}
                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                                gap: '8px',
                                marginTop: orientation === 'portrait' ? '10px' : '6px',
                              }}
                            >
                              <div
                                style={{
                                  border: '1px solid #cbd5e1',
                                  padding: '5px 8px',
                                  textAlign: 'center',
                                }}
                              >
                                <div style={{ fontSize: '11px', color: '#475569' }}>
                                  অর্থবছর (জুলাই — জুন)
                                </div>
                                <div
                                  style={{
                                    fontSize: '13.5px',
                                    fontWeight: 'bold',
                                    color: '#0f172a',
                                  }}
                                >
                                  {settings.coverFiscalYearLabel?.trim() ||
                                    toBengaliDigits(annualBookSummary.yearLabel)}
                                </div>
                              </div>
                              <div
                                style={{
                                  border: '1px solid #cbd5e1',
                                  padding: '5px 8px',
                                  textAlign: 'center',
                                }}
                              >
                                <div style={{ fontSize: '11px', color: '#475569' }}>
                                  রেজিস্টার সময়কাল
                                </div>
                                <div
                                  style={{
                                    fontSize: '12.5px',
                                    fontWeight: 'bold',
                                    color: '#0f172a',
                                  }}
                                >
                                  {toBengaliDigits(showDate(appliedMeta.startISO))} —{' '}
                                  {toBengaliDigits(showDate(appliedMeta.endISO))}
                                </div>
                              </div>
                              <div
                                style={{
                                  border: '1px solid #cbd5e1',
                                  padding: '5px 8px',
                                  textAlign: 'center',
                                }}
                              >
                                <div style={{ fontSize: '11px', color: '#475569' }}>
                                  মোট রেজিস্টার পৃষ্ঠা
                                </div>
                                <div
                                  style={{
                                    fontSize: '13.5px',
                                    fontWeight: 'bold',
                                    color: '#0f172a',
                                  }}
                                >
                                  {toBengaliDigits(totalDocPages)} পৃষ্ঠা
                                </div>
                              </div>
                            </div>
                          </div>

                          {/* Graphical Full-Year Summary Section */}
                          <div
                            style={{
                              border: '1px solid #334155',
                              padding:
                                orientation === 'portrait' ? '12px 14px' : '8px 12px',
                              backgroundColor: '#ffffff',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: orientation === 'portrait' ? '10px' : '6px',
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                borderBottom: '1px solid #cbd5e1',
                                paddingBottom: '4px',
                              }}
                            >
                              <div
                                style={{
                                  fontSize: '14px',
                                  fontWeight: 'bold',
                                  color: '#0f172a',
                                }}
                              >
                                {settings.coverSummaryHeading?.trim() ||
                                  'বার্ষিক আদায় ও চালান সারসংক্ষেপ'}{' '}
                                ({toBengaliDigits(annualBookSummary.yearLabel)})
                              </div>
                              <div style={{ fontSize: '11.5px', color: '#475569' }}>
                                সক্রিয় মাস:{' '}
                                {toBengaliDigits(
                                  annualBookSummary.totals.activeMonthsCount
                                )}
                                টি · খাত:{' '}
                                {toBengaliDigits(annualBookSummary.categories.length)}টি
                              </div>
                            </div>

                            {/* 4 KPI Summary Cards */}
                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                                gap: '8px',
                              }}
                            >
                              <div
                                style={{
                                  border: '1px solid #cbd5e1',
                                  backgroundColor: '#f8fafc',
                                  padding: '6px 8px',
                                  WebkitPrintColorAdjust: 'exact',
                                  printColorAdjust: 'exact',
                                }}
                              >
                                <div style={{ fontSize: '11px', color: '#475569' }}>
                                  মোট চালান সংখ্যা
                                </div>
                                <div
                                  style={{
                                    fontSize: '15px',
                                    fontWeight: 'bold',
                                    color: '#0f172a',
                                  }}
                                >
                                  {toBengaliDigits(
                                    annualBookSummary.totals.totalChallans
                                  )}
                                  টি
                                </div>
                                <div style={{ fontSize: '10.5px', color: '#334155' }}>
                                  মূল:{' '}
                                  {toBengaliDigits(annualBookSummary.totals.mainCount)} ·
                                  আয়কর:{' '}
                                  {toBengaliDigits(annualBookSummary.totals.taxCount)}
                                </div>
                              </div>

                              <div
                                style={{
                                  border: '1px solid #cbd5e1',
                                  backgroundColor: '#f8fafc',
                                  padding: '6px 8px',
                                  WebkitPrintColorAdjust: 'exact',
                                  printColorAdjust: 'exact',
                                }}
                              >
                                <div style={{ fontSize: '11px', color: '#475569' }}>
                                  {activeMode === 'grain'
                                    ? 'মোট পরিমাণ (মে. টন)'
                                    : 'মূল খাতের আদায়'}
                                </div>
                                <div
                                  style={{
                                    fontSize: '15px',
                                    fontWeight: 'bold',
                                    color: '#0f766e',
                                  }}
                                >
                                  {activeMode === 'grain'
                                    ? `${fmtBnQty(annualBookSummary.totals.qtyTotal) || '০'} টন`
                                    : `${fmtBnAmount(annualBookSummary.totals.mainAmount) || '০'} ৳`}
                                </div>
                                <div style={{ fontSize: '10.5px', color: '#334155' }}>
                                  {activeMode === 'grain'
                                    ? `মূল: ${fmtBnAmount(annualBookSummary.totals.mainAmount) || '০'} ৳`
                                    : `ভ্যাট: ${fmtBnAmount(annualBookSummary.totals.vatAmount) || '০'} ৳`}
                                </div>
                              </div>

                              <div
                                style={{
                                  border: '1px solid #cbd5e1',
                                  backgroundColor: '#f8fafc',
                                  padding: '6px 8px',
                                  WebkitPrintColorAdjust: 'exact',
                                  printColorAdjust: 'exact',
                                }}
                              >
                                <div style={{ fontSize: '11px', color: '#475569' }}>
                                  আয়কর ও ভ্যাট জমা
                                </div>
                                <div
                                  style={{
                                    fontSize: '15px',
                                    fontWeight: 'bold',
                                    color: '#1d4ed8',
                                  }}
                                >
                                  {fmtBnAmount(annualBookSummary.totals.taxAmount) || '০'}{' '}
                                  ৳
                                </div>
                                <div style={{ fontSize: '10.5px', color: '#334155' }}>
                                  ভ্যাট:{' '}
                                  {fmtBnAmount(annualBookSummary.totals.vatAmount) || '০'}{' '}
                                  ৳
                                </div>
                              </div>

                              <div
                                style={{
                                  border: '1px solid #881337',
                                  backgroundColor: '#fff1f2',
                                  padding: '6px 8px',
                                  WebkitPrintColorAdjust: 'exact',
                                  printColorAdjust: 'exact',
                                }}
                              >
                                <div style={{ fontSize: '11px', color: '#881337' }}>
                                  বার্ষিক সর্বমোট জমা
                                </div>
                                <div
                                  style={{
                                    fontSize: '15px',
                                    fontWeight: 'bold',
                                    color: '#881337',
                                  }}
                                >
                                  {fmtBnAmount(
                                    annualBookSummary.totals.combinedAmount
                                  ) || '০'}{' '}
                                  ৳
                                </div>
                                <div style={{ fontSize: '10.5px', color: '#881337' }}>
                                  সরকারি কোষাগার
                                </div>
                              </div>
                            </div>

                            {/* Graphical Category Horizontal Bar Chart */}
                            <div>
                              <div
                                style={{
                                  fontSize: '12px',
                                  fontWeight: 'bold',
                                  color: '#1e293b',
                                  marginBottom: '5px',
                                }}
                              >
                                খাতভিত্তিক আনুপাতিক আদায় চিত্র
                              </div>
                              {topCatsForChart.length === 0 ? (
                                <div
                                  style={{
                                    fontSize: '12px',
                                    color: '#64748b',
                                    padding: '8px 0',
                                  }}
                                >
                                  এই বছরের কোনো খাতভিত্তিক তথ্য পাওয়া যায়নি।
                                </div>
                              ) : (
                                <div
                                  style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap:
                                      orientation === 'portrait' ? '6px' : '4px',
                                  }}
                                >
                                  {topCatsForChart.map((cat, idx) => {
                                    const widthPct = Math.max(
                                      3,
                                      Math.round((cat.combinedAmount / maxCatAmt) * 100)
                                    );
                                    const sharePct =
                                      annualBookSummary.totals.combinedAmount > 0
                                        ? (cat.combinedAmount /
                                            annualBookSummary.totals.combinedAmount) *
                                          100
                                        : 0;
                                    const fillColor =
                                      barColors[idx % barColors.length];
                                    return (
                                      <div key={`cov-bar-${cat.khatName}`}>
                                        <div
                                          style={{
                                            display: 'flex',
                                            justifyContent: 'space-between',
                                            fontSize: '11.5px',
                                            marginBottom: '2px',
                                          }}
                                        >
                                          <span style={{ fontWeight: 'bold' }}>
                                            {cat.khatName} (
                                            {toBengaliDigits(cat.totalChallans)}টি)
                                          </span>
                                          <span>
                                            <strong>
                                              {fmtBnAmount(cat.combinedAmount) || '০'} ৳
                                            </strong>{' '}
                                            (
                                            {toBengaliDigits(sharePct.toFixed(1))}
                                            %)
                                          </span>
                                        </div>
                                        <div
                                          style={{
                                            width: '100%',
                                            height:
                                              orientation === 'portrait'
                                                ? '11px'
                                                : '8px',
                                            backgroundColor: '#e2e8f0',
                                            border: '1px solid #cbd5e1',
                                            overflow: 'hidden',
                                            WebkitPrintColorAdjust: 'exact',
                                            printColorAdjust: 'exact',
                                          }}
                                        >
                                          <div
                                            style={{
                                              width: `${widthPct}%`,
                                              height: '100%',
                                              backgroundColor: fillColor,
                                              WebkitPrintColorAdjust: 'exact',
                                              printColorAdjust: 'exact',
                                            }}
                                          />
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>

                            {/* 12-Month Yearly Graphical Activity Spark-Bars */}
                            <div>
                              <div
                                style={{
                                  fontSize: '12px',
                                  fontWeight: 'bold',
                                  color: '#1e293b',
                                  marginBottom: '4px',
                                }}
                              >
                                মাসভিত্তিক বার্ষিক জমা প্রবণতা (
                                {annualBookSummary.periodLabel} ·{' '}
                                {toBengaliDigits(annualBookSummary.yearLabel)})
                              </div>
                              <div
                                style={{
                                  display: 'grid',
                                  gridTemplateColumns: 'repeat(12, minmax(0, 1fr))',
                                  gap: '5px',
                                  alignItems: 'end',
                                  border: '1px solid #cbd5e1',
                                  backgroundColor: '#f8fafc',
                                  padding:
                                    orientation === 'portrait'
                                      ? '8px 6px 5px 6px'
                                      : '6px 6px 4px 6px',
                                  WebkitPrintColorAdjust: 'exact',
                                  printColorAdjust: 'exact',
                                }}
                              >
                                {annualBookSummary.months.map((m) => {
                                  const barMaxPx =
                                    orientation === 'portrait' ? 54 : 34;
                                  const barPx =
                                    m.combinedAmount > 0
                                      ? Math.max(
                                          6,
                                          Math.round(
                                            (m.combinedAmount / maxMonthAmt) * barMaxPx
                                          )
                                        )
                                      : 2;
                                  return (
                                    <div
                                      key={`cov-m-${m.monthKey}`}
                                      style={{
                                        display: 'flex',
                                        flexDirection: 'column',
                                        alignItems: 'center',
                                        gap: '2px',
                                      }}
                                    >
                                      <div
                                        style={{
                                          fontSize: '9px',
                                          color:
                                            m.totalChallans > 0
                                              ? '#0f172a'
                                              : '#94a3b8',
                                          fontWeight: 'bold',
                                        }}
                                      >
                                        {m.totalChallans > 0
                                          ? `${toBengaliDigits(m.totalChallans)}`
                                          : '—'}
                                      </div>
                                      <div
                                        style={{
                                          width: '100%',
                                          maxWidth: '22px',
                                          height: `${barMaxPx}px`,
                                          display: 'flex',
                                          alignItems: 'flex-end',
                                          justifyContent: 'center',
                                        }}
                                      >
                                        <div
                                          style={{
                                            width: '100%',
                                            height: `${barPx}px`,
                                            backgroundColor:
                                              m.combinedAmount > 0
                                                ? '#9f1239'
                                                : '#cbd5e1',
                                            WebkitPrintColorAdjust: 'exact',
                                            printColorAdjust: 'exact',
                                          }}
                                        />
                                      </div>
                                      <div
                                        style={{
                                          fontSize: '8.5px',
                                          fontWeight: 'bold',
                                          color: '#334155',
                                          whiteSpace: 'nowrap',
                                        }}
                                      >
                                        {m.shortLabel}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          </div>

                          {/* Cover Note Strip */}
                          <div
                            style={{
                              borderTop: '1px dashed #64748b',
                              paddingTop: '6px',
                              fontSize: '12px',
                              color: '#334155',
                              textAlign: 'center',
                            }}
                          >
                            {settings.coverFooterNote?.trim() ||
                              'অফিসিয়াল চালান যাচাই ও অর্থবছর ভিত্তিক স্থায়ী রেজিস্টার সংরক্ষণ বই'}
                          </div>
                        </div>
                      </div>

                      {renderA4Footer(1, totalDocPages)}
                    </div>
                  )}

                  {/* REGISTER TABLE PAGES */}
                  {pages.map((pageUnits, pageIdx) => {
                    const isLastPage = pageIdx === pages.length - 1;
                    const pageNum = coverCount + pageIdx + 1;
                    return (
                      <div
                        key={`a4-page-${pageIdx}`}
                        className={`a4-sheet-page a4-register-page font-nikosh ${
                          orientation === 'portrait'
                            ? 'a4-page-portrait'
                            : 'a4-page-landscape'
                        }`}
                      >
                        <div className="a4-page-content">
                          {renderA4Header()}

                          {activeMode === 'grain' ? (
                            <table
                              style={{
                                width: '100%',
                                tableLayout: 'fixed',
                                borderCollapse: 'collapse',
                              }}
                            >
                              <thead>{renderGrainA4Thead()}</thead>
                              <tbody>
                                {pageUnits.length === 0 ? (
                                  <tr>
                                    <td
                                      colSpan={11 + customCols.length}
                                      style={{
                                        textAlign: 'center',
                                        padding: '16px',
                                        fontSize: cellFontPx,
                                      }}
                                    >
                                      এই সময়ে কোনো খাদ্যশস্য চালান পাওয়া যায়নি।
                                    </td>
                                  </tr>
                                ) : (
                                  renderGrainA4Rows(pageUnits, false)
                                )}
                                {isLastPage && renderGrainA4TotalsRow(false)}
                              </tbody>
                            </table>
                          ) : (
                            <table
                              style={{
                                width: '100%',
                                tableLayout: 'fixed',
                                borderCollapse: 'collapse',
                              }}
                            >
                              <thead>{renderLicenseA4Thead()}</thead>
                              <tbody>
                                {pageUnits.length === 0 ? (
                                  <tr>
                                    <td
                                      colSpan={
                                        9 +
                                        customCols.length +
                                        (showLicenseDoColumn ? 1 : 0)
                                      }
                                      style={{
                                        textAlign: 'center',
                                        padding: '16px',
                                        fontSize: cellFontPx,
                                      }}
                                    >
                                      এই সময়ে কোনো লাইসেন্স বা অন্যান্য চালান পাওয়া যায়নি।
                                    </td>
                                  </tr>
                                ) : (
                                  renderLicenseA4Rows(pageUnits, false)
                                )}
                                {isLastPage && renderLicenseA4TotalsRow(false)}
                              </tbody>
                            </table>
                          )}
                        </div>

                        {renderA4Footer(pageNum, totalDocPages)}
                      </div>
                    );
                  })}

                  {/* MONTHLY TOP-SHEET BREAKDOWN PAGES */}
                  {topSheetPages.map((monthChunk, tIdx) => {
                    const isLastTopSheet = tIdx === topSheetPages.length - 1;
                    const pageNum = coverCount + pages.length + tIdx + 1;
                    const topFont = orientation === 'portrait' ? '13px' : '14px';
                    const topSubFont =
                      orientation === 'portrait' ? '11px' : '12px';
                    const topPad =
                      orientation === 'portrait' ? '4px 4.5px' : '4.5px 6px';
                    let serialCounter = topSheetPages
                      .slice(0, tIdx)
                      .reduce(
                        (acc, grp) =>
                          acc + grp.reduce((s, m) => s + m.categories.length, 0),
                        0
                      );

                    return (
                      <div
                        key={`a4-topsheet-${tIdx}`}
                        className={`a4-sheet-page a4-register-page font-nikosh ${
                          orientation === 'portrait'
                            ? 'a4-page-portrait'
                            : 'a4-page-landscape'
                        }`}
                      >
                        <div className="a4-page-content">
                          {renderHeaderWithLogos(
                            <>
                              <div
                                style={{
                                  fontSize:
                                    orientation === 'portrait'
                                      ? '16px'
                                      : '17.5px',
                                  fontWeight: 'bold',
                                  lineHeight: 1.25,
                                }}
                              >
                                গণপ্রজাতন্ত্রী বাংলাদেশ সরকার
                              </div>
                              <div
                                style={{
                                  fontSize:
                                    orientation === 'portrait' ? '14px' : '15px',
                                  fontWeight: 'bold',
                                  lineHeight: 1.25,
                                }}
                              >
                                {settings.officeSubtitle ||
                                  'উপজেলা খাদ্য নিয়ন্ত্রকের কার্যালয়'}
                                , {settings.officeTitle || 'উজিরপুর, বরিশাল'}।
                              </div>
                              <div
                                style={{
                                  fontSize:
                                    orientation === 'portrait'
                                      ? '15px'
                                      : '16.5px',
                                  fontWeight: 'bold',
                                  marginTop: '2px',
                                  lineHeight: 1.25,
                                }}
                              >
                                মাসভিত্তিক ও খাতভিত্তিক চালান সারসংক্ষেপ নোট
                                (টপশীট) —{' '}
                                {activeMode === 'grain'
                                  ? appliedMeta.category === 'সকল'
                                    ? 'খাদ্যশস্য'
                                    : appliedMeta.category
                                  : appliedMeta.category === 'সকল'
                                    ? 'লাইসেন্স ও অন্যান্য'
                                    : appliedMeta.category}
                              </div>
                              <div
                                style={{
                                  fontSize:
                                    orientation === 'portrait'
                                      ? '12.5px'
                                      : '13.5px',
                                  marginTop: '1px',
                                }}
                              >
                                সময়কাল:{' '}
                                {toBengaliDigits(showDate(appliedMeta.startISO))}{' '}
                                হতে{' '}
                                {toBengaliDigits(showDate(appliedMeta.endISO))}{' '}
                                পর্যন্ত
                                {appliedMeta.unionName !== 'সব ইউনিয়ন'
                                  ? ` · ইউনিয়ন: ${appliedMeta.unionName}`
                                  : ''}
                              </div>
                            </>,
                            headerLogoPx,
                            orientation === 'portrait' ? '7px' : '9px'
                          )}

                          <table
                            style={{
                              width: '100%',
                              tableLayout: 'fixed',
                              borderCollapse: 'collapse',
                            }}
                          >
                            <thead>
                              <tr>
                                <th
                                  style={{
                                    width: '6%',
                                    textAlign: 'center',
                                    fontSize: topFont,
                                    padding: topPad,
                                  }}
                                >
                                  ক্রমিক
                                </th>
                                <th
                                  style={{
                                    width: '13%',
                                    textAlign: 'center',
                                    fontSize: topFont,
                                    padding: topPad,
                                  }}
                                >
                                  মাস
                                </th>
                                <th
                                  style={{
                                    width: activeMode === 'grain' ? '18%' : '22%',
                                    textAlign: 'left',
                                    fontSize: topFont,
                                    padding: topPad,
                                  }}
                                >
                                  খাত
                                </th>
                                <th
                                  style={{
                                    width: activeMode === 'grain' ? '17%' : '20%',
                                    textAlign: 'center',
                                    fontSize: topFont,
                                    padding: topPad,
                                  }}
                                >
                                  মোট চালান সংখ্যা
                                </th>
                                {activeMode === 'grain' && (
                                  <th
                                    style={{
                                      width: '10%',
                                      textAlign: 'right',
                                      fontSize: topFont,
                                      padding: topPad,
                                    }}
                                  >
                                    পরিমাণ (মে. টন)
                                  </th>
                                )}
                                <th
                                  style={{
                                    width: activeMode === 'grain' ? '12%' : '13%',
                                    textAlign: 'right',
                                    fontSize: topFont,
                                    padding: topPad,
                                  }}
                                >
                                  মোট টাকার পরিমাণ (মূল)
                                </th>
                                <th
                                  style={{
                                    width: '9%',
                                    textAlign: 'right',
                                    fontSize: topFont,
                                    padding: topPad,
                                  }}
                                >
                                  ভ্যাট
                                </th>
                                <th
                                  style={{
                                    width: '11%',
                                    textAlign: 'right',
                                    fontSize: topFont,
                                    padding: topPad,
                                  }}
                                >
                                  আয়কর
                                </th>
                                <th
                                  style={{
                                    width: activeMode === 'grain' ? '14%' : '16%',
                                    textAlign: 'right',
                                    fontSize: topFont,
                                    padding: topPad,
                                  }}
                                >
                                  সর্বমোট (মূল + ভ্যাট + আয়কর)
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {monthChunk.flatMap((m) => {
                                const catRows = m.categories.map((c, cIdx) => {
                                  serialCounter += 1;
                                  return (
                                    <tr key={`${m.monthKey}-${c.khatName}`}>
                                      <td
                                        style={{
                                          textAlign: 'center',
                                          fontWeight: 'bold',
                                          fontSize: topFont,
                                          padding: topPad,
                                        }}
                                      >
                                        {toBengaliDigits(serialCounter)}
                                      </td>
                                      {cIdx === 0 && (
                                        <td
                                          rowSpan={m.categories.length}
                                          style={{
                                            textAlign: 'center',
                                            fontWeight: 'bold',
                                            fontSize: topFont,
                                            padding: topPad,
                                            backgroundColor: '#f8fafc',
                                          }}
                                        >
                                          {m.monthLabel}
                                        </td>
                                      )}
                                      <td
                                        style={{
                                          textAlign: 'left',
                                          fontWeight: 'bold',
                                          fontSize: topFont,
                                          padding: topPad,
                                        }}
                                      >
                                        {c.khatName}
                                      </td>
                                      <td
                                        style={{
                                          textAlign: 'center',
                                          fontSize: topFont,
                                          padding: topPad,
                                        }}
                                      >
                                        <div style={{ fontWeight: 'bold' }}>
                                          {toBengaliDigits(c.totalChallans)}টি
                                        </div>
                                        <div
                                          style={{
                                            fontSize: topSubFont,
                                            color: '#334155',
                                          }}
                                        >
                                          মূল: {toBengaliDigits(c.mainCount)} ·
                                          আয়কর: {toBengaliDigits(c.taxCount)} ·
                                          ভ্যাট: {toBengaliDigits(c.vatCount)}
                                        </div>
                                      </td>
                                      {activeMode === 'grain' && (
                                        <td
                                          style={{
                                            textAlign: 'right',
                                            fontSize: topFont,
                                            padding: topPad,
                                          }}
                                        >
                                          {fmtBnQty(c.qtyTotal) || '—'}
                                        </td>
                                      )}
                                      <td
                                        style={{
                                          textAlign: 'right',
                                          fontWeight: 'bold',
                                          fontSize: topFont,
                                          padding: topPad,
                                        }}
                                      >
                                        {fmtBnAmount(c.mainAmount) || '০'}
                                      </td>
                                      <td
                                        style={{
                                          textAlign: 'right',
                                          fontSize: topFont,
                                          padding: topPad,
                                        }}
                                      >
                                        {fmtBnAmount(c.vatAmount) || '০'}
                                      </td>
                                      <td
                                        style={{
                                          textAlign: 'right',
                                          fontSize: topFont,
                                          padding: topPad,
                                        }}
                                      >
                                        {fmtBnAmount(c.taxAmount) || '০'}
                                      </td>
                                      <td
                                        style={{
                                          textAlign: 'right',
                                          fontWeight: 'bold',
                                          fontSize: topFont,
                                          padding: topPad,
                                        }}
                                      >
                                        {fmtBnAmount(c.combinedAmount) || '০'}
                                      </td>
                                    </tr>
                                  );
                                });

                                return [
                                  ...catRows,
                                  <tr
                                    key={`${m.monthKey}-subtotal`}
                                    style={{ backgroundColor: '#eef2f6' }}
                                  >
                                    <th
                                      colSpan={3}
                                      style={{
                                        textAlign: 'right',
                                        fontWeight: 'bold',
                                        fontSize: topFont,
                                        padding: topPad,
                                      }}
                                    >
                                      {m.monthLabel} — মাসিক মোট
                                    </th>
                                    <th
                                      style={{
                                        textAlign: 'center',
                                        fontSize: topFont,
                                        padding: topPad,
                                      }}
                                    >
                                      <div>
                                        {toBengaliDigits(
                                          m.monthTotals.totalChallans
                                        )}
                                        টি
                                      </div>
                                      <div
                                        style={{
                                          fontSize: topSubFont,
                                          fontWeight: 'normal',
                                        }}
                                      >
                                        মূল:{' '}
                                        {toBengaliDigits(m.monthTotals.mainCount)}{' '}
                                        · আয়কর:{' '}
                                        {toBengaliDigits(m.monthTotals.taxCount)} ·
                                        ভ্যাট:{' '}
                                        {toBengaliDigits(m.monthTotals.vatCount)}
                                      </div>
                                    </th>
                                    {activeMode === 'grain' && (
                                      <th
                                        style={{
                                          textAlign: 'right',
                                          fontSize: topFont,
                                          padding: topPad,
                                        }}
                                      >
                                        {fmtBnQty(m.monthTotals.qtyTotal) || '—'}
                                      </th>
                                    )}
                                    <th
                                      style={{
                                        textAlign: 'right',
                                        fontSize: topFont,
                                        padding: topPad,
                                      }}
                                    >
                                      {fmtBnAmount(m.monthTotals.mainAmount) || '০'}
                                    </th>
                                    <th
                                      style={{
                                        textAlign: 'right',
                                        fontSize: topFont,
                                        padding: topPad,
                                      }}
                                    >
                                      {fmtBnAmount(m.monthTotals.vatAmount) || '০'}
                                    </th>
                                    <th
                                      style={{
                                        textAlign: 'right',
                                        fontSize: topFont,
                                        padding: topPad,
                                      }}
                                    >
                                      {fmtBnAmount(m.monthTotals.taxAmount) || '০'}
                                    </th>
                                    <th
                                      style={{
                                        textAlign: 'right',
                                        fontSize: topFont,
                                        padding: topPad,
                                      }}
                                    >
                                      {fmtBnAmount(m.monthTotals.combinedAmount) ||
                                        '০'}
                                    </th>
                                  </tr>,
                                ];
                              })}

                              {isLastTopSheet && (
                                <tr style={{ backgroundColor: '#e2e8f0' }}>
                                  <th
                                    colSpan={3}
                                    style={{
                                      textAlign: 'right',
                                      fontWeight: 'bold',
                                      fontSize: topFont,
                                      padding: topPad,
                                    }}
                                  >
                                    সর্বমোট (টপশীট যোগফল)
                                  </th>
                                  <th
                                    style={{
                                      textAlign: 'center',
                                      fontSize: topFont,
                                      padding: topPad,
                                    }}
                                  >
                                    <div>
                                      {toBengaliDigits(
                                        monthlyTopSheet.grandTotals.totalChallans
                                      )}
                                      টি
                                    </div>
                                    <div
                                      style={{
                                        fontSize: topSubFont,
                                        fontWeight: 'normal',
                                      }}
                                    >
                                      মূল:{' '}
                                      {toBengaliDigits(
                                        monthlyTopSheet.grandTotals.mainCount
                                      )}{' '}
                                      · আয়কর:{' '}
                                      {toBengaliDigits(
                                        monthlyTopSheet.grandTotals.taxCount
                                      )}{' '}
                                      · ভ্যাট:{' '}
                                      {toBengaliDigits(
                                        monthlyTopSheet.grandTotals.vatCount
                                      )}
                                    </div>
                                  </th>
                                  {activeMode === 'grain' && (
                                    <th
                                      style={{
                                        textAlign: 'right',
                                        fontSize: topFont,
                                        padding: topPad,
                                      }}
                                    >
                                      {fmtBnQty(
                                        monthlyTopSheet.grandTotals.qtyTotal
                                      ) || '—'}
                                    </th>
                                  )}
                                  <th
                                    style={{
                                      textAlign: 'right',
                                      fontSize: topFont,
                                      padding: topPad,
                                    }}
                                  >
                                    {fmtBnAmount(
                                      monthlyTopSheet.grandTotals.mainAmount
                                    ) || '০'}
                                  </th>
                                  <th
                                    style={{
                                      textAlign: 'right',
                                      fontSize: topFont,
                                      padding: topPad,
                                    }}
                                  >
                                    {fmtBnAmount(
                                      monthlyTopSheet.grandTotals.vatAmount
                                    ) || '০'}
                                  </th>
                                  <th
                                    style={{
                                      textAlign: 'right',
                                      fontSize: topFont,
                                      padding: topPad,
                                    }}
                                  >
                                    {fmtBnAmount(
                                      monthlyTopSheet.grandTotals.taxAmount
                                    ) || '০'}
                                  </th>
                                  <th
                                    style={{
                                      textAlign: 'right',
                                      fontSize: topFont,
                                      padding: topPad,
                                    }}
                                  >
                                    {fmtBnAmount(
                                      monthlyTopSheet.grandTotals.combinedAmount
                                    ) || '০'}
                                  </th>
                                </tr>
                              )}
                            </tbody>
                          </table>

                          {isLastTopSheet && (
                            <div
                              style={{
                                marginTop: '10px',
                                border: '1px solid #475569',
                                backgroundColor: '#f8fafc',
                                padding: '6px 9px',
                                fontSize: topFont,
                                lineHeight: 1.45,
                                color: '#000000',
                              }}
                            >
                              <div
                                style={{ fontWeight: 'bold', marginBottom: '2px' }}
                              >
                                নোট (মাসভিত্তিক খাতওয়ারী সারসংক্ষেপ):
                              </div>
                              <div>
                                উক্ত সময়কালে মোট{' '}
                                <strong>
                                  {toBengaliDigits(monthlyTopSheet.months.length)}টি
                                </strong>{' '}
                                মাসে সর্বমোট{' '}
                                <strong>
                                  {toBengaliDigits(
                                    monthlyTopSheet.grandTotals.totalChallans
                                  )}
                                  টি
                                </strong>{' '}
                                চালান (মূল:{' '}
                                {toBengaliDigits(
                                  monthlyTopSheet.grandTotals.mainCount
                                )}
                                টি, আয়কর:{' '}
                                {toBengaliDigits(
                                  monthlyTopSheet.grandTotals.taxCount
                                )}
                                টি, ভ্যাট:{' '}
                                {toBengaliDigits(
                                  monthlyTopSheet.grandTotals.vatCount
                                )}
                                টি) জমা হয়েছে। এর মধ্যে মূল খাতের মোট টাকা{' '}
                                <strong>
                                  {fmtBnAmount(
                                    monthlyTopSheet.grandTotals.mainAmount
                                  ) || '০'}
                                </strong>{' '}
                                ৳, ভ্যাট{' '}
                                <strong>
                                  {fmtBnAmount(
                                    monthlyTopSheet.grandTotals.vatAmount
                                  ) || '০'}
                                </strong>{' '}
                                ৳ এবং আয়কর{' '}
                                <strong>
                                  {fmtBnAmount(
                                    monthlyTopSheet.grandTotals.taxAmount
                                  ) || '০'}
                                </strong>{' '}
                                ৳ সহ সর্বমোট{' '}
                                <strong>
                                  {fmtBnAmount(
                                    monthlyTopSheet.grandTotals.combinedAmount
                                  ) || '০'}
                                </strong>{' '}
                                ৳ সরকারি কোষাগারে জমাকৃত হয়েছে।
                              </div>
                            </div>
                          )}
                        </div>

                        {renderA4Footer(pageNum, totalDocPages)}
                      </div>
                    );
                  })}

                  {/* FINAL PAGE: FULL-YEAR DETAILED CATEGORY TOP-SHEET */}
                  {showAnnualSheet && (
                    <div
                      key="a4-annual-topsheet"
                      className={`a4-sheet-page a4-register-page font-nikosh ${
                        orientation === 'portrait'
                          ? 'a4-page-portrait'
                          : 'a4-page-landscape'
                      }`}
                    >
                      <div className="a4-page-content">
                        {renderHeaderWithLogos(
                          <>
                            <div
                              style={{
                                fontSize:
                                  orientation === 'portrait' ? '16px' : '17.5px',
                                fontWeight: 'bold',
                                lineHeight: 1.25,
                              }}
                            >
                              গণপ্রজাতন্ত্রী বাংলাদেশ সরকার
                            </div>
                            <div
                              style={{
                                fontSize:
                                  orientation === 'portrait' ? '14px' : '15px',
                                fontWeight: 'bold',
                                lineHeight: 1.25,
                              }}
                            >
                              {settings.officeSubtitle ||
                                'উপজেলা খাদ্য নিয়ন্ত্রকের কার্যালয়'}
                              , {settings.officeTitle || 'উজিরপুর, বরিশাল'}।
                            </div>
                            <div
                              style={{
                                fontSize:
                                  orientation === 'portrait' ? '15px' : '16.5px',
                                fontWeight: 'bold',
                                marginTop: '2px',
                                lineHeight: 1.25,
                              }}
                            >
                              পূর্ণ বছরের বিস্তারিত ও খাতভিত্তিক টপশীট — অর্থবছর{' '}
                              {settings.coverFiscalYearLabel?.trim() ||
                                toBengaliDigits(annualBookSummary.yearLabel)}{' '}
                              (
                              {activeMode === 'grain'
                                ? 'খাদ্যশস্য'
                                : 'লাইসেন্স ও অন্যান্য'}
                              )
                            </div>
                            <div
                              style={{
                                fontSize:
                                  orientation === 'portrait' ? '12px' : '13px',
                                marginTop: '1px',
                              }}
                            >
                              অর্থবছর: {toBengaliDigits(annualBookSummary.yearLabel)} (
                              {annualBookSummary.periodLabel}) · হালনাগাদ:{' '}
                              {toBengaliDigits(showDate(appliedMeta.endISO))}
                              {appliedMeta.unionName !== 'সব ইউনিয়ন'
                                ? ` · ইউনিয়ন: ${appliedMeta.unionName}`
                                : ''}
                            </div>
                          </>,
                          headerLogoPx,
                          orientation === 'portrait' ? '7px' : '8px'
                        )}

                        {(() => {
                          const annFont =
                            orientation === 'portrait' ? '12.5px' : '13.5px';
                          const annSub =
                            orientation === 'portrait' ? '10.5px' : '11.5px';
                          const annPad =
                            orientation === 'portrait' ? '3.5px 4px' : '4px 5px';
                          return (
                            <>
                              <table
                                style={{
                                  width: '100%',
                                  tableLayout: 'fixed',
                                  borderCollapse: 'collapse',
                                }}
                              >
                                <thead>
                                  <tr>
                                    <th
                                      style={{
                                        width: '6%',
                                        textAlign: 'center',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      ক্রমিক
                                    </th>
                                    <th
                                      style={{
                                        width: activeMode === 'grain' ? '19%' : '23%',
                                        textAlign: 'left',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      খাতের নাম
                                    </th>
                                    <th
                                      style={{
                                        width: activeMode === 'grain' ? '19%' : '22%',
                                        textAlign: 'center',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      বার্ষিক চালান সংখ্যা
                                    </th>
                                    {activeMode === 'grain' && (
                                      <th
                                        style={{
                                          width: '11%',
                                          textAlign: 'right',
                                          fontSize: annFont,
                                          padding: annPad,
                                        }}
                                      >
                                        পরিমাণ (মে. টন)
                                      </th>
                                    )}
                                    <th
                                      style={{
                                        width: activeMode === 'grain' ? '13%' : '14%',
                                        textAlign: 'right',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      মূল খাতের টাকা
                                    </th>
                                    <th
                                      style={{
                                        width: '9%',
                                        textAlign: 'right',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      ভ্যাট
                                    </th>
                                    <th
                                      style={{
                                        width: '10%',
                                        textAlign: 'right',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      আয়কর
                                    </th>
                                    <th
                                      style={{
                                        width: activeMode === 'grain' ? '13%' : '14%',
                                        textAlign: 'right',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      বার্ষিক সর্বমোট
                                    </th>
                                    <th
                                      style={{
                                        width: '8%',
                                        textAlign: 'center',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      অংশ (%)
                                    </th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {annualBookSummary.categories.map((cat, cIdx) => {
                                    const pct =
                                      annualBookSummary.totals.combinedAmount > 0
                                        ? (cat.combinedAmount /
                                            annualBookSummary.totals
                                              .combinedAmount) *
                                          100
                                        : 0;
                                    return (
                                      <tr key={`ann-cat-${cat.khatName}`}>
                                        <td
                                          style={{
                                            textAlign: 'center',
                                            fontWeight: 'bold',
                                            fontSize: annFont,
                                            padding: annPad,
                                          }}
                                        >
                                          {toBengaliDigits(cIdx + 1)}
                                        </td>
                                        <td
                                          style={{
                                            textAlign: 'left',
                                            fontWeight: 'bold',
                                            fontSize: annFont,
                                            padding: annPad,
                                          }}
                                        >
                                          {cat.khatName}
                                        </td>
                                        <td
                                          style={{
                                            textAlign: 'center',
                                            fontSize: annFont,
                                            padding: annPad,
                                          }}
                                        >
                                          <div style={{ fontWeight: 'bold' }}>
                                            {toBengaliDigits(cat.totalChallans)}টি
                                          </div>
                                          <div
                                            style={{
                                              fontSize: annSub,
                                              color: '#334155',
                                            }}
                                          >
                                            মূল: {toBengaliDigits(cat.mainCount)} ·
                                            আয়কর: {toBengaliDigits(cat.taxCount)} ·
                                            ভ্যাট: {toBengaliDigits(cat.vatCount)}
                                          </div>
                                        </td>
                                        {activeMode === 'grain' && (
                                          <td
                                            style={{
                                              textAlign: 'right',
                                              fontSize: annFont,
                                              padding: annPad,
                                            }}
                                          >
                                            {fmtBnQty(cat.qtyTotal) || '—'}
                                          </td>
                                        )}
                                        <td
                                          style={{
                                            textAlign: 'right',
                                            fontWeight: 'bold',
                                            fontSize: annFont,
                                            padding: annPad,
                                          }}
                                        >
                                          {fmtBnAmount(cat.mainAmount) || '০'}
                                        </td>
                                        <td
                                          style={{
                                            textAlign: 'right',
                                            fontSize: annFont,
                                            padding: annPad,
                                          }}
                                        >
                                          {fmtBnAmount(cat.vatAmount) || '০'}
                                        </td>
                                        <td
                                          style={{
                                            textAlign: 'right',
                                            fontSize: annFont,
                                            padding: annPad,
                                          }}
                                        >
                                          {fmtBnAmount(cat.taxAmount) || '০'}
                                        </td>
                                        <td
                                          style={{
                                            textAlign: 'right',
                                            fontWeight: 'bold',
                                            fontSize: annFont,
                                            padding: annPad,
                                          }}
                                        >
                                          {fmtBnAmount(cat.combinedAmount) || '০'}
                                        </td>
                                        <td
                                          style={{
                                            textAlign: 'center',
                                            fontWeight: 'bold',
                                            fontSize: annFont,
                                            padding: annPad,
                                          }}
                                        >
                                          {toBengaliDigits(pct.toFixed(1))}%
                                        </td>
                                      </tr>
                                    );
                                  })}

                                  <tr style={{ backgroundColor: '#e2e8f0' }}>
                                    <th
                                      colSpan={2}
                                      style={{
                                        textAlign: 'right',
                                        fontWeight: 'bold',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      পূর্ণ বছরের সর্বমোট
                                    </th>
                                    <th
                                      style={{
                                        textAlign: 'center',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      <div>
                                        {toBengaliDigits(
                                          annualBookSummary.totals.totalChallans
                                        )}
                                        টি
                                      </div>
                                      <div
                                        style={{
                                          fontSize: annSub,
                                          fontWeight: 'normal',
                                        }}
                                      >
                                        মূল:{' '}
                                        {toBengaliDigits(
                                          annualBookSummary.totals.mainCount
                                        )}{' '}
                                        · আয়কর:{' '}
                                        {toBengaliDigits(
                                          annualBookSummary.totals.taxCount
                                        )}{' '}
                                        · ভ্যাট:{' '}
                                        {toBengaliDigits(
                                          annualBookSummary.totals.vatCount
                                        )}
                                      </div>
                                    </th>
                                    {activeMode === 'grain' && (
                                      <th
                                        style={{
                                          textAlign: 'right',
                                          fontSize: annFont,
                                          padding: annPad,
                                        }}
                                      >
                                        {fmtBnQty(
                                          annualBookSummary.totals.qtyTotal
                                        ) || '—'}
                                      </th>
                                    )}
                                    <th
                                      style={{
                                        textAlign: 'right',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      {fmtBnAmount(
                                        annualBookSummary.totals.mainAmount
                                      ) || '০'}
                                    </th>
                                    <th
                                      style={{
                                        textAlign: 'right',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      {fmtBnAmount(
                                        annualBookSummary.totals.vatAmount
                                      ) || '০'}
                                    </th>
                                    <th
                                      style={{
                                        textAlign: 'right',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      {fmtBnAmount(
                                        annualBookSummary.totals.taxAmount
                                      ) || '০'}
                                    </th>
                                    <th
                                      style={{
                                        textAlign: 'right',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      {fmtBnAmount(
                                        annualBookSummary.totals.combinedAmount
                                      ) || '০'}
                                    </th>
                                    <th
                                      style={{
                                        textAlign: 'center',
                                        fontSize: annFont,
                                        padding: annPad,
                                      }}
                                    >
                                      ১০০%
                                    </th>
                                  </tr>
                                </tbody>
                              </table>

                              {/* Compact 12-Month Full-Year Breakdown Grid */}
                              <div style={{ marginTop: '9px' }}>
                                <div
                                  style={{
                                    fontSize: annFont,
                                    fontWeight: 'bold',
                                    color: '#0f172a',
                                    marginBottom: '4px',
                                  }}
                                >
                                  মাসওয়ারী অর্থবছরের বিস্তারিত হিসাব (
                                  {annualBookSummary.periodLabel} ·{' '}
                                  {toBengaliDigits(annualBookSummary.yearLabel)})
                                </div>
                                <div
                                  style={{
                                    display: 'grid',
                                    gridTemplateColumns:
                                      'repeat(4, minmax(0, 1fr))',
                                    gap: '5px',
                                  }}
                                >
                                  {annualBookSummary.months.map((m) => (
                                    <div
                                      key={`ann-m-${m.monthKey}`}
                                      style={{
                                        border: '1px solid #94a3b8',
                                        backgroundColor:
                                          m.totalChallans > 0
                                            ? '#ffffff'
                                            : '#f8fafc',
                                        padding: '4px 6px',
                                        fontSize: annSub,
                                        lineHeight: 1.3,
                                        WebkitPrintColorAdjust: 'exact',
                                        printColorAdjust: 'exact',
                                      }}
                                    >
                                      <div
                                        style={{
                                          display: 'flex',
                                          justifyContent: 'space-between',
                                          fontWeight: 'bold',
                                          borderBottom: '1px solid #e2e8f0',
                                          paddingBottom: '1px',
                                          marginBottom: '2px',
                                        }}
                                      >
                                        <span>{m.fullLabel}</span>
                                        <span>
                                          {m.totalChallans > 0
                                            ? `${toBengaliDigits(m.totalChallans)}টি`
                                            : '—'}
                                        </span>
                                      </div>
                                      <div>
                                        মোট:{' '}
                                        <strong>
                                          {fmtBnAmount(m.combinedAmount) || '০'} ৳
                                        </strong>
                                      </div>
                                      <div style={{ color: '#334155' }}>
                                        মূল: {fmtBnAmount(m.mainAmount) || '০'} · কর:{' '}
                                        {fmtBnAmount(m.taxAmount) || '০'}
                                        {m.vatAmount > 0
                                          ? ` · ভ্যাট: ${fmtBnAmount(m.vatAmount)}`
                                          : ''}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </div>

                              {/* Narrative Annual Summary Box */}
                              <div
                                style={{
                                  marginTop: '9px',
                                  border: '1px solid #475569',
                                  backgroundColor: '#f8fafc',
                                  padding: '6px 9px',
                                  fontSize: annFont,
                                  lineHeight: 1.45,
                                  color: '#000000',
                                  WebkitPrintColorAdjust: 'exact',
                                  printColorAdjust: 'exact',
                                }}
                              >
                                <div
                                  style={{
                                    fontWeight: 'bold',
                                    marginBottom: '2px',
                                  }}
                                >
                                  বার্ষিক সারসংক্ষেপ নোট (পূর্ণ বছর টপশীট):
                                </div>
                                <div>
                                  অর্থবছর{' '}
                                  <strong>
                                    {toBengaliDigits(annualBookSummary.yearLabel)}
                                  </strong>{' '}
                                  ({annualBookSummary.periodLabel})-এ মোট{' '}
                                  <strong>
                                    {toBengaliDigits(
                                      annualBookSummary.totals.activeMonthsCount
                                    )}
                                    টি
                                  </strong>{' '}
                                  মাসে{' '}
                                  <strong>
                                    {toBengaliDigits(
                                      annualBookSummary.categories.length
                                    )}
                                    টি
                                  </strong>{' '}
                                  খাতের বিপরীতে সর্বমোট{' '}
                                  <strong>
                                    {toBengaliDigits(
                                      annualBookSummary.totals.totalChallans
                                    )}
                                    টি
                                  </strong>{' '}
                                  চালান (মূল:{' '}
                                  {toBengaliDigits(
                                    annualBookSummary.totals.mainCount
                                  )}
                                  টি, আয়কর:{' '}
                                  {toBengaliDigits(
                                    annualBookSummary.totals.taxCount
                                  )}
                                  টি, ভ্যাট:{' '}
                                  {toBengaliDigits(
                                    annualBookSummary.totals.vatCount
                                  )}
                                  টি) দাখিল হয়েছে। এর মধ্যে মূল খাতে{' '}
                                  <strong>
                                    {fmtBnAmount(
                                      annualBookSummary.totals.mainAmount
                                    ) || '০'}
                                  </strong>{' '}
                                  ৳, ভ্যাট{' '}
                                  <strong>
                                    {fmtBnAmount(
                                      annualBookSummary.totals.vatAmount
                                    ) || '০'}
                                  </strong>{' '}
                                  ৳ এবং আয়কর{' '}
                                  <strong>
                                    {fmtBnAmount(
                                      annualBookSummary.totals.taxAmount
                                    ) || '০'}
                                  </strong>{' '}
                                  ৳ সহ বছরজুড়ে সর্বমোট{' '}
                                  <strong>
                                    {fmtBnAmount(
                                      annualBookSummary.totals.combinedAmount
                                    ) || '০'}
                                  </strong>{' '}
                                  ৳ সরকারি কোষাগারে জমাকৃত হয়েছে।
                                </div>
                              </div>
                            </>
                          );
                        })()}
                      </div>

                      {renderA4Footer(totalDocPages, totalDocPages)}
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        </A4FitPreview>
      )}

      {/* Floating Action Bar (Far Left) + Bottom Zoom +/- Controls */}
      {report && (
        <div
          className="no-print fixed bottom-20 inset-x-2 z-40 flex items-center justify-between gap-1.5 pointer-events-none md:inset-x-6 md:bottom-6"
          role="toolbar"
          aria-label="রেজিস্টার প্রিন্ট, পেজ ও জুম নিয়ন্ত্রণ"
        >
          <div className="pointer-events-auto flex items-center gap-1 rounded-2xl border border-slate-200 bg-white/95 p-1 shadow-xl backdrop-blur">
            <button
              type="button"
              onClick={() => setOrientation('portrait')}
              title="পোর্ট্রেট মোড (A4)"
              aria-label="পোর্ট্রেট মোড"
              className={`flex h-9 w-8 sm:h-11 sm:w-11 items-center justify-center rounded-xl transition-colors cursor-pointer ${
                orientation === 'portrait'
                  ? 'bg-rose-700 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <RectangleVertical className="h-4 w-4 sm:h-5 sm:w-5" />
            </button>

            <button
              type="button"
              onClick={() => setOrientation('landscape')}
              title="ল্যান্ডস্কেপ মোড (A4)"
              aria-label="ল্যান্ডস্কেপ মোড"
              className={`flex h-9 w-8 sm:h-11 sm:w-11 items-center justify-center rounded-xl transition-colors cursor-pointer ${
                orientation === 'landscape'
                  ? 'bg-rose-700 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <RectangleHorizontal className="h-4 w-4 sm:h-5 sm:w-5" />
            </button>

            <div className="h-5 w-px bg-slate-200 mx-0.5" aria-hidden="true" />

            <button
              type="button"
              onClick={downloadExcelCsv}
              title="Excel / CSV ডাউনলোড"
              aria-label="Excel ডাউনলোড"
              className="flex h-9 w-8 sm:h-11 sm:w-11 items-center justify-center rounded-xl bg-emerald-700 text-white hover:bg-emerald-800 cursor-pointer"
            >
              <FileSpreadsheet className="h-4 w-4 sm:h-5 sm:w-5" />
            </button>

            <button
              type="button"
              disabled={pdfLoading}
              onClick={() => void downloadPdf()}
              title="PDF ডাউনলোড (Nikosh)"
              aria-label="PDF ডাউনলোড"
              className={`flex h-9 sm:h-11 items-center justify-center gap-1 rounded-xl bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-90 cursor-pointer transition-all ${
                pdfLoading && pdfProgress && pdfProgress.total > 1
                  ? 'w-auto px-2 sm:px-2.5'
                  : 'w-8 sm:w-11'
              }`}
            >
              {pdfLoading ? (
                <>
                  <Loader2 className="h-4 w-4 sm:h-5 sm:w-5 animate-spin shrink-0" />
                  {pdfProgress && pdfProgress.total > 1 && (
                    <span className="text-[11px] font-extrabold tabular-nums whitespace-nowrap">
                      {toBengaliDigits(pdfProgress.done)}/{toBengaliDigits(pdfProgress.total)}
                    </span>
                  )}
                </>
              ) : (
                <FileDown className="h-4 w-4 sm:h-5 sm:w-5" />
              )}
            </button>

            <button
              type="button"
              onClick={() =>
                void triggerPrint(
                  `Challan_Register_${appliedMeta?.startISO || 'report'}`,
                  downloadPdf
                )
              }
              title="প্রিন্ট (A4)"
              aria-label="প্রিন্ট"
              className="flex h-9 w-8 sm:h-11 sm:w-11 items-center justify-center rounded-xl bg-slate-900 text-white hover:bg-slate-800 cursor-pointer"
            >
              <Printer className="h-4 w-4 sm:h-5 sm:w-5" />
            </button>
          </div>

          <div className="pointer-events-auto flex items-center gap-0.5 rounded-2xl border border-slate-200 bg-white/95 p-1 shadow-xl backdrop-blur">
            <button
              type="button"
              onClick={() => stepPreviewZoom(-0.05)}
              title="জুম কমান"
              aria-label="জুম কমান"
              className="flex h-9 w-8 sm:h-11 sm:w-10 items-center justify-center rounded-xl text-slate-700 hover:bg-slate-100 cursor-pointer"
            >
              <Minus className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => setPreviewScale(null)}
              title="স্ক্রিন অনুযায়ী ফিট করুন"
              aria-label="স্ক্রিন অনুযায়ী ফিট"
              className={`inline-flex h-9 sm:h-11 items-center gap-1 rounded-xl px-1.5 sm:px-2.5 text-[11px] sm:text-xs font-bold transition-colors whitespace-nowrap cursor-pointer ${
                previewScale === null
                  ? 'bg-rose-700 text-white'
                  : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              <Maximize2 className="h-3.5 w-3.5" />
              <span>ফিট</span>
            </button>

            <button
              type="button"
              onClick={() => stepPreviewZoom(0.05)}
              title="জুম বাড়ান"
              aria-label="জুম বাড়ান"
              className="flex h-9 w-8 sm:h-11 sm:w-10 items-center justify-center rounded-xl text-slate-700 hover:bg-slate-100 cursor-pointer"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}



