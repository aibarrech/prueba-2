import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALL_UNIQUE_ROOM_NAMES,
  CENTER_CODE,
  CENTER_NAME,
  DEFAULT_FORMAT_ID,
  DEPARTMENT_ID,
  ROOM_GROUPS,
  TIME_SLOTS,
} from './src/data/roomGroups.ts';
import type {
  DayTimetableResponse,
  GridDaySchedule,
  PeriodDetail,
  RoomDaySchedule,
  SlotState,
  TeacherDaySession,
  TeacherInfo,
  TeacherScheduleResponse,
  WeekDaySummary,
} from './src/data/roomGroups.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Hardcoded institutional WebUntis origin (UPV/EHU) — never derived from user input
const WEBUNTIS_ORIGIN = 'https://ehu.webuntis.com';
const WEBUNTIS_BASE = `${WEBUNTIS_ORIGIN}/WebUntis`;
const WEBUNTIS_PUBLIC_URL = `${WEBUNTIS_BASE}/?school=ehu`;
const UPSTREAM_USER_AGENT = 'Ingenieria306-Horarios/2.0';

// Resilience & anti-deconfiguration timings
const PAGECONFIG_TTL_MS = 20 * 60 * 1000;
const WEEK_CACHE_TTL_MS = 5 * 60 * 1000;
const FORCE_COOLDOWN_MS = 2 * 1000;
const UPSTREAM_TIMEOUT_MS = 14_000;
const MAX_CACHED_WEEKS = 24;
const MAX_CACHED_TEACHERS = 120;
const FETCH_CONCURRENCY = 10;
const MIN_HEALTHY_SYNC_RATIO = 0.7;

interface RoomDirectoryEntry {
  id: number;
  name: string;
  longName: string;
  capacity: number;
}

interface PageConfigCache {
  cookieHeader: string;
  departmentId: number;
  formatId: number;
  roomsByName: Map<string, RoomDirectoryEntry>;
  roomsByNormalizedName: Map<string, RoomDirectoryEntry>;
  teachersById: Map<number, TeacherInfo>;
  teachersByCode: Map<string, TeacherInfo>;
  lastImportTimestamp: number | null;
  fetchedAt: number;
}

interface RawWebUntisElement {
  type: number;
  id: number;
  name?: string;
  forename?: string;
  longName?: string;
  displayname?: string;
  alternatename?: string;
  dids?: number[];
  capacity?: number;
}

interface RawWebUntisPeriodElement {
  type: number;
  id: number;
  missing?: boolean;
  state?: string;
}

interface RawWebUntisPeriod {
  id: number;
  date: number; // YYYYMMDD
  startTime: number; // HHMM
  endTime: number; // HHMM
  lessonCode?: string;
  cellState?: string;
  lessonText?: string;
  periodText?: string;
  substText?: string;
  user?: string;
  is?: {
    cancelled?: boolean;
    exam?: boolean;
    event?: boolean;
    confirmed?: boolean;
  };
  elements?: RawWebUntisPeriodElement[];
}

interface RawPageConfigResponse {
  data?: {
    lastImportTimestamp?: number;
    elements?: RawWebUntisElement[];
    formats?: Array<{ id: number; name?: string }>;
    departments?: Array<{ id: number; name?: string; label?: string }>;
    filters?: Array<{
      property?: string;
      selected?: number;
      elements?: Array<{ id: number; name?: string; label?: string }>;
    }>;
  };
  error?: unknown;
}

interface RawWeeklyDataResponse {
  data?: {
    result?: {
      data?: {
        elementPeriods?: Record<string, RawWebUntisPeriod[]>;
        elements?: RawWebUntisElement[];
      };
      lastImportTimestamp?: number;
    };
  };
  error?: unknown;
}

interface WeekCacheEntry {
  weekKey: string;
  fetchedAt: number;
  lastImportTimestamp: number | null;
  syncedRooms: number;
  failedRooms: number;
  roomMeta: Map<string, RoomDirectoryEntry>;
  // dateYYYYMMDD -> roomName -> PeriodDetail[]
  byDateAndRoom: Map<string, Map<string, PeriodDetail[]>>;
}

interface TeacherWeekCacheEntry {
  fetchedAt: number;
  sessionsByDateNum: Map<number, TeacherDaySession[]>;
}

let pageConfigCache: PageConfigCache | null = null;
let pageConfigInFlight: Promise<PageConfigCache> | null = null;
let lastKnownDepartmentId: number = DEPARTMENT_ID;

const weekCache = new Map<string, WeekCacheEntry>();
const weekInFlight = new Map<string, Promise<WeekCacheEntry>>();
const teacherWeekCache = new Map<string, TeacherWeekCacheEntry>();
const teacherWeekInFlight = new Map<string, Promise<TeacherWeekCacheEntry>>();

function isValidISODate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (y < 2020 || y > 2035 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function getTodayMadridISO(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function getMondayKey(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const dow = dt.getUTCDay();
  const offset = dow === 0 ? -6 : 1 - dow;
  dt.setUTCDate(dt.getUTCDate() + offset);
  const ry = dt.getUTCFullYear();
  const rm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const rd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ry}-${rm}-${rd}`;
}

function addDaysISO(isoDate: string, delta: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + delta);
  const ry = dt.getUTCFullYear();
  const rm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const rd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ry}-${rm}-${rd}`;
}

function isoToDateNum(isoDate: string): number {
  return Number(isoDate.replace(/-/g, ''));
}

function formatUntisTime(hhmm: number): string {
  const h = Math.floor(hhmm / 100);
  const m = hhmm % 100;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toTitleCaseName(raw: string): string {
  const minor = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'e', 'i']);
  return raw
    .trim()
    .split(/\s+/)
    .map((word, idx) => {
      const lower = word.toLowerCase();
      if (idx > 0 && minor.has(lower)) return lower;
      return lower
        .split('-')
        .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : ''))
        .join('-');
    })
    .join(' ');
}

function formatTeacherFullName(el: RawWebUntisElement): string {
  const forename = (el.forename || '').trim();
  const surname = (el.longName || '').trim();
  const code = (el.name || '').trim();
  if (forename && surname && surname !== code) {
    return toTitleCaseName(`${forename} ${surname}`);
  }
  if (surname && surname !== code) {
    return toTitleCaseName(surname);
  }
  if (el.displayname && el.displayname !== code) {
    return toTitleCaseName(el.displayname);
  }
  return code;
}

function normalizeRoomKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toUpperCase();
}

function mergeCookieStrings(baseCookie: string, incomingCookie: string): string {
  const jar = new Map<string, string>();
  for (const source of [baseCookie, incomingCookie]) {
    if (!source) continue;
    for (const part of source.split(';')) {
      const trimmed = part.trim();
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed.slice(eqIdx + 1).trim();
        if (key) jar.set(key, val);
      }
    }
  }
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function extractCookies(response: Response): string {
  const headersObj = response.headers as Headers & {
    getSetCookie?: () => string[];
  };
  if (typeof headersObj.getSetCookie === 'function') {
    return headersObj
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0].trim())
      .filter(Boolean)
      .join('; ');
  }
  const single = response.headers.get('set-cookie');
  if (!single) return '';
  return single
    .split(',')
    .map((part) => part.split(';')[0].trim())
    .filter((part) => part.includes('='))
    .join('; ');
}

async function parseJsonSafely<T>(res: Response, contextLabel: string): Promise<T> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const text = await res.text();
  if (!text || (!contentType.includes('json') && text.trim().startsWith('<'))) {
    throw new Error(
      `WebUntis devolvió una respuesta no JSON (${contextLabel}, estado ${res.status}).`
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`JSON inválido recibido de WebUntis (${contextLabel}).`);
  }
}

async function bootstrapWebUntisSession(): Promise<string> {
  const res = await fetch(WEBUNTIS_PUBLIC_URL, {
    method: 'GET',
    headers: {
      'User-Agent': UPSTREAM_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
    },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(
      `WebUntis no permitió iniciar sesión pública (HTTP ${res.status}).`
    );
  }

  const cookieHeader = extractCookies(res);
  if (!cookieHeader) {
    throw new Error('No se pudieron obtener cookies de sesión de WebUntis.');
  }
  return cookieHeader;
}

function resolveRoomMeta(
  name: string,
  roomsByName: Map<string, RoomDirectoryEntry>,
  roomsByNormalizedName: Map<string, RoomDirectoryEntry>
): RoomDirectoryEntry | undefined {
  return (
    roomsByName.get(name) ?? roomsByNormalizedName.get(normalizeRoomKey(name))
  );
}

function countMatchedTargetRooms(
  roomsByName: Map<string, RoomDirectoryEntry>,
  roomsByNormalizedName: Map<string, RoomDirectoryEntry>
): number {
  let matched = 0;
  for (const name of ALL_UNIQUE_ROOM_NAMES) {
    if (resolveRoomMeta(name, roomsByName, roomsByNormalizedName)) {
      matched += 1;
    }
  }
  return matched;
}

function discoverEngineeringDepartmentId(
  json: RawPageConfigResponse
): number | null {
  const candidates = [
    ...(json.data?.departments ?? []),
    ...(json.data?.filters?.find((f) => f.property === 'departmentId')
      ?.elements ?? []),
  ];
  for (const dept of candidates) {
    if (!dept || typeof dept.id !== 'number') continue;
    const text = `${dept.name ?? ''} ${dept.label ?? ''}`
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    if (
      (text.includes('ingenier') && text.includes('bilbao')) ||
      (text.includes('ingeniaritz') && text.includes('bilbo'))
    ) {
      return dept.id;
    }
  }
  return null;
}

function pickPreferredFormatId(json: RawPageConfigResponse): number {
  const formats = json.data?.formats ?? [];
  // Prefer 306-Euiti Bilbao (id 5) because it includes room element states (ABSENT/CANCEL)
  const exactDefault = formats.find((f) => f.id === DEFAULT_FORMAT_ID);
  if (exactDefault) return exactDefault.id;
  const eibAulasFmt = formats.find(
    (f) => typeof f.id === 'number' && /306_eib_aulas/i.test(f.name ?? '')
  );
  if (eibAulasFmt) return eibAulasFmt.id;
  const centerFmt = formats.find(
    (f) => typeof f.id === 'number' && (f.name ?? '').includes(CENTER_CODE)
  );
  if (centerFmt) return centerFmt.id;
  const fmtOne = formats.find((f) => f.id === 1);
  if (fmtOne) return fmtOne.id;
  const firstValid = formats.find((f) => typeof f.id === 'number' && f.id > 0);
  return firstValid?.id ?? DEFAULT_FORMAT_ID;
}

async function fetchRawPageConfig(
  elementType: 2 | 4,
  departmentId: number,
  cookieHeader: string
): Promise<{ json: RawPageConfigResponse; cookieHeader: string }> {
  const params = new URLSearchParams({
    type: String(elementType),
    'filter.departmentId': String(departmentId),
  });
  const url = `${WEBUNTIS_BASE}/api/public/timetable/weekly/pageconfig?${params.toString()}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Cookie: cookieHeader,
      Accept: 'application/json',
      'User-Agent': UPSTREAM_USER_AGENT,
    },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(
      `WebUntis pageconfig (type=${elementType}, dept=${departmentId}) respondió con HTTP ${res.status}`
    );
  }

  const nextCookie = mergeCookieStrings(cookieHeader, extractCookies(res));
  const json = await parseJsonSafely<RawPageConfigResponse>(
    res,
    `pageconfig type=${elementType}`
  );
  if (!json.data || json.error) {
    throw new Error(
      `WebUntis pageconfig (type=${elementType}) devolvió un error o datos vacíos.`
    );
  }

  return { json, cookieHeader: nextCookie };
}

function populateRoomMaps(
  elements: RawWebUntisElement[] | undefined,
  preferredDeptId: number,
  roomsByName: Map<string, RoomDirectoryEntry>,
  roomsByNormalizedName: Map<string, RoomDirectoryEntry>
): void {
  const list = elements ?? [];
  // First pass: elements belonging explicitly to preferredDeptId take priority
  // Second pass: any remaining elements act as fallback
  for (const pass of ['preferred', 'fallback'] as const) {
    for (const el of list) {
      if (!el || typeof el.id !== 'number' || typeof el.name !== 'string') {
        continue;
      }
      const inPreferred =
        Array.isArray(el.dids) && el.dids.includes(preferredDeptId);
      if (pass === 'preferred' && !inPreferred) continue;
      if (pass === 'fallback' && inPreferred) continue;

      const entry: RoomDirectoryEntry = {
        id: el.id,
        name: el.name,
        longName: (el.longName ?? el.name).trim(),
        capacity: typeof el.capacity === 'number' ? el.capacity : 0,
      };

      if (!roomsByName.has(el.name)) {
        roomsByName.set(el.name, entry);
      }
      const normKey = normalizeRoomKey(el.name);
      if (!roomsByNormalizedName.has(normKey)) {
        roomsByNormalizedName.set(normKey, entry);
      }
    }
  }
}

async function getPageConfig(forceRefresh = false): Promise<PageConfigCache> {
  const now = Date.now();
  const minHealthyRooms = Math.ceil(
    ALL_UNIQUE_ROOM_NAMES.length * MIN_HEALTHY_SYNC_RATIO
  );

  if (
    !forceRefresh &&
    pageConfigCache &&
    now - pageConfigCache.fetchedAt < PAGECONFIG_TTL_MS &&
    countMatchedTargetRooms(
      pageConfigCache.roomsByName,
      pageConfigCache.roomsByNormalizedName
    ) >= minHealthyRooms
  ) {
    return pageConfigCache;
  }

  // Deduplicate concurrent config refreshes (even when forced) to prevent session storms
  if (pageConfigInFlight) {
    return pageConfigInFlight;
  }

  const promise = (async (): Promise<PageConfigCache> => {
    const roomsByName = new Map<string, RoomDirectoryEntry>();
    const roomsByNormalizedName = new Map<string, RoomDirectoryEntry>();

    // Step 0: Always bootstrap fresh anonymous WebUntis cookies for ehu
    let cookieHeader = await bootstrapWebUntisSession();

    // Step 1: Query Engineering department explicitly (prevents WebUntis defaulting to another school)
    let activeDeptId = lastKnownDepartmentId;
    let { json: roomsJson, cookieHeader: nextCookie } = await fetchRawPageConfig(
      4,
      activeDeptId,
      cookieHeader
    );
    cookieHeader = nextCookie;
    populateRoomMaps(
      roomsJson.data?.elements,
      activeDeptId,
      roomsByName,
      roomsByNormalizedName
    );

    let matchedCount = countMatchedTargetRooms(
      roomsByName,
      roomsByNormalizedName
    );

    // Step 2: If WebUntis ever changed Engineering's departmentId, auto-discover it
    if (matchedCount < ALL_UNIQUE_ROOM_NAMES.length) {
      const discoveredDept = discoverEngineeringDepartmentId(roomsJson);
      if (discoveredDept !== null && discoveredDept !== activeDeptId) {
        try {
          const discoveredRes = await fetchRawPageConfig(
            4,
            discoveredDept,
            cookieHeader
          );
          cookieHeader = discoveredRes.cookieHeader;
          roomsJson = discoveredRes.json;
          populateRoomMaps(
            roomsJson.data?.elements,
            discoveredDept,
            roomsByName,
            roomsByNormalizedName
          );
          const newMatched = countMatchedTargetRooms(
            roomsByName,
            roomsByNormalizedName
          );
          if (newMatched > matchedCount) {
            activeDeptId = discoveredDept;
            lastKnownDepartmentId = discoveredDept;
            matchedCount = newMatched;
          }
        } catch (err) {
          console.warn('[WebUntis] Auto-discovery de departamento falló:', err);
        }
      }
    }

    // Step 3: Universal fallback (filter.departmentId=-1) if any target rooms sit outside activeDeptId
    if (matchedCount < ALL_UNIQUE_ROOM_NAMES.length) {
      try {
        const allRes = await fetchRawPageConfig(4, -1, cookieHeader);
        cookieHeader = allRes.cookieHeader;
        populateRoomMaps(
          allRes.json.data?.elements,
          activeDeptId,
          roomsByName,
          roomsByNormalizedName
        );
        matchedCount = countMatchedTargetRooms(
          roomsByName,
          roomsByNormalizedName
        );
      } catch (err) {
        console.warn('[WebUntis] Fallback global de aulas (dept=-1) falló:', err);
      }
    }

    if (matchedCount === 0) {
      throw new Error(
        'No se pudieron localizar las aulas de la Escuela de Ingeniería (Centro 306) en WebUntis.'
      );
    }

    // Step 4: Load teacher catalog for Engineering department (with global fallback)
    let teacherElements: RawWebUntisElement[] = [];
    try {
      const teachersRes = await fetchRawPageConfig(2, activeDeptId, cookieHeader);
      cookieHeader = teachersRes.cookieHeader;
      teacherElements = teachersRes.json.data?.elements ?? [];
      if (teacherElements.length === 0) {
        const allTeachersRes = await fetchRawPageConfig(2, -1, cookieHeader);
        cookieHeader = allTeachersRes.cookieHeader;
        teacherElements = allTeachersRes.json.data?.elements ?? [];
      }
    } catch {
      teacherElements = [];
    }

    const teachersById = new Map<number, TeacherInfo>();
    const teachersByCode = new Map<string, TeacherInfo>();
    for (const t of teacherElements) {
      if (t && typeof t.id === 'number' && typeof t.name === 'string') {
        const info: TeacherInfo = {
          id: t.id,
          code: t.name,
          fullName: formatTeacherFullName(t),
        };
        teachersById.set(t.id, info);
        teachersByCode.set(t.name.toUpperCase(), info);
      }
    }

    const state: PageConfigCache = {
      cookieHeader,
      departmentId: activeDeptId,
      formatId: pickPreferredFormatId(roomsJson),
      roomsByName,
      roomsByNormalizedName,
      teachersById,
      teachersByCode,
      lastImportTimestamp:
        typeof roomsJson.data?.lastImportTimestamp === 'number'
          ? roomsJson.data.lastImportTimestamp
          : null,
      fetchedAt: Date.now(),
    };

    pageConfigCache = state;
    return state;
  })();

  pageConfigInFlight = promise;
  try {
    return await promise;
  } finally {
    pageConfigInFlight = null;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current]);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => runWorker()
  );
  await Promise.all(workers);
  return results;
}

function computeMergedBlocks(list: PeriodDetail[]): PeriodDetail[] {
  list.sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);

  const chains: PeriodDetail[][] = [];
  for (const p of list) {
    const key = `${p.subject}|${p.group}|${p.teacher}|${p.lessonType}`;
    const matchChain = chains.find((c) => {
      const last = c[c.length - 1];
      const lastKey = `${last.subject}|${last.group}|${last.teacher}|${last.lessonType}`;
      return lastKey === key && p.startTime <= last.endTime;
    });
    if (matchChain) {
      matchChain.push(p);
    } else {
      chains.push([p]);
    }
  }

  for (const chain of chains) {
    const minStart = Math.min(...chain.map((c) => c.startTime));
    const maxEnd = Math.max(...chain.map((c) => c.endTime));
    const blockStartLabel = formatUntisTime(minStart);
    const blockEndLabel = formatUntisTime(maxEnd);
    for (const item of chain) {
      item.blockStartLabel = blockStartLabel;
      item.blockEndLabel = blockEndLabel;
    }
  }

  return list;
}

function parseRoomWeeklyPeriods(
  roomId: number,
  config: PageConfigCache,
  rawData: RawWeeklyDataResponse
): Map<string, PeriodDetail[]> {
  const byDate = new Map<string, PeriodDetail[]>();
  const resultData = rawData.data?.result?.data;
  if (!resultData) return byDate;

  const elementLookup = new Map<string, RawWebUntisElement>();
  for (const el of resultData.elements ?? []) {
    elementLookup.set(`${el.type}:${el.id}`, el);
  }

  const rawPeriods = resultData.elementPeriods?.[String(roomId)] ?? [];

  for (const period of rawPeriods) {
    if (!period || typeof period.date !== 'number') continue;
    const cellState = (period.cellState ?? 'STANDARD').toUpperCase();
    const isCancelled =
      cellState === 'CANCEL' ||
      cellState === 'FREE' ||
      Boolean(period.is?.cancelled);

    const roomRef = (period.elements ?? []).find(
      (el) => el.type === 4 && el.id === roomId
    );
    const roomRemoved =
      roomRef?.missing === true ||
      roomRef?.state === 'ABSENT' ||
      roomRef?.state === 'CANCEL';

    if (isCancelled || roomRemoved) {
      continue;
    }

    const subjects: string[] = [];
    const subjectsAlt: string[] = [];
    const groups: string[] = [];
    const teachers: TeacherInfo[] = [];
    const seenTeacherIds = new Set<number>();

    for (const ref of period.elements ?? []) {
      const info = elementLookup.get(`${ref.type}:${ref.id}`);
      if (!info) continue;
      if (ref.type === 3) {
        const primary = (info.longName || info.name || '').trim();
        const alt = (info.alternatename || '').trim();
        if (primary && !subjects.includes(primary)) subjects.push(primary);
        if (alt && alt !== primary && !subjectsAlt.includes(alt)) {
          subjectsAlt.push(alt);
        }
      } else if (ref.type === 1) {
        const label = (
          info.alternatename ||
          info.name ||
          info.longName ||
          ''
        ).trim();
        if (label && !groups.includes(label)) groups.push(label);
      } else if (ref.type === 2) {
        if (!seenTeacherIds.has(info.id)) {
          seenTeacherIds.add(info.id);
          const catalogMatch = config.teachersById.get(info.id);
          teachers.push(
            catalogMatch ?? {
              id: info.id,
              code: info.name || String(info.id),
              fullName: formatTeacherFullName(info),
            }
          );
        }
      }
    }

    const rawText = (period.lessonText || period.periodText || '').trim();
    const isActivity = period.lessonCode === 'WEBUNTIS_ACTIVITY';
    const subjectLabel =
      subjects.join(' / ') ||
      rawText ||
      (isActivity ? 'Reserva especial' : 'Docencia programada');
    const lessonType = isActivity
      ? 'Reserva / Actividad'
      : rawText || 'Docencia';
    const reservedBy = (period.user || '').trim();

    // If no type=2 element was attached, try resolving user code via teachersByCode
    if (teachers.length === 0 && reservedBy) {
      const byCode = config.teachersByCode.get(reservedBy.toUpperCase());
      if (byCode) {
        teachers.push(byCode);
      }
    }

    const startLabel = formatUntisTime(period.startTime);
    const endLabel = formatUntisTime(period.endTime);

    const dateKey = String(period.date);
    const detail: PeriodDetail = {
      id: period.id,
      startTime: period.startTime,
      endTime: period.endTime,
      startLabel,
      endLabel,
      blockStartLabel: startLabel,
      blockEndLabel: endLabel,
      cellState,
      subject: subjectLabel,
      subjectAlt: subjectsAlt.join(' / '),
      group: groups.join(', '),
      groups,
      teacher: teachers.map((t) => t.fullName).join(', '),
      teachers,
      reservedBy,
      lessonType,
      lessonText: (period.lessonText || '').trim(),
      periodText: (period.periodText || '').trim(),
      substText: (period.substText || '').trim(),
      isExam: cellState === 'EXAM' || Boolean(period.is?.exam),
    };

    const existing = byDate.get(dateKey);
    if (existing) {
      existing.push(detail);
    } else {
      byDate.set(dateKey, [detail]);
    }
  }

  for (const [dateKey, list] of byDate) {
    byDate.set(dateKey, computeMergedBlocks(list));
  }

  return byDate;
}

async function fetchSingleRoomWeek(
  entry: RoomDirectoryEntry,
  weekKey: string,
  config: PageConfigCache
): Promise<{
  byDate: Map<string, PeriodDetail[]>;
  lastImportTimestamp: number | null;
}> {
  const params = new URLSearchParams({
    elementType: '4',
    elementId: String(entry.id),
    date: weekKey,
    formatId: String(config.formatId),
  });
  const url = `${WEBUNTIS_BASE}/api/public/timetable/weekly/data?${params.toString()}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Cookie: config.cookieHeader,
      Accept: 'application/json',
      'User-Agent': UPSTREAM_USER_AGENT,
    },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} para aula ${entry.name}`);
  }

  const raw = await parseJsonSafely<RawWeeklyDataResponse>(
    res,
    `aula ${entry.name}`
  );
  if (raw.error || !raw.data?.result?.data) {
    throw new Error(`Respuesta incompleta de WebUntis para aula ${entry.name}`);
  }

  const byDate = parseRoomWeeklyPeriods(entry.id, config, raw);
  const lastImportTimestamp =
    typeof raw.data.result.lastImportTimestamp === 'number'
      ? raw.data.result.lastImportTimestamp
      : null;

  return { byDate, lastImportTimestamp };
}

async function fetchWeekData(
  weekKey: string,
  forceRefresh: boolean
): Promise<{ entry: WeekCacheEntry; cached: boolean; staleFallback?: boolean }> {
  const now = Date.now();
  const existing = weekCache.get(weekKey);
  const minHealthyRooms = Math.ceil(
    ALL_UNIQUE_ROOM_NAMES.length * MIN_HEALTHY_SYNC_RATIO
  );

  if (existing && existing.syncedRooms >= minHealthyRooms) {
    const age = now - existing.fetchedAt;
    if (!forceRefresh && age < WEEK_CACHE_TTL_MS) {
      return { entry: existing, cached: true };
    }
    if (forceRefresh && age < FORCE_COOLDOWN_MS) {
      return { entry: existing, cached: true };
    }
  }

  const inFlight = weekInFlight.get(weekKey);
  if (inFlight) {
    const entry = await inFlight;
    return { entry, cached: false };
  }

  const fetchPromise = (async (): Promise<WeekCacheEntry> => {
    let config = await getPageConfig(forceRefresh);

    const resolveTargets = (cfg: PageConfigCache) => {
      const list: Array<{ name: string; entry: RoomDirectoryEntry }> = [];
      for (const name of ALL_UNIQUE_ROOM_NAMES) {
        const entry = resolveRoomMeta(
          name,
          cfg.roomsByName,
          cfg.roomsByNormalizedName
        );
        if (entry) list.push({ name, entry });
      }
      return list;
    };

    let roomsToFetch = resolveTargets(config);
    if (roomsToFetch.length < minHealthyRooms) {
      config = await getPageConfig(true);
      roomsToFetch = resolveTargets(config);
    }

    if (roomsToFetch.length === 0) {
      pageConfigCache = null;
      throw new Error(
        'No se pudieron resolver las aulas del centro 306 desde WebUntis.'
      );
    }

    const byDateAndRoom = new Map<string, Map<string, PeriodDetail[]>>();
    const roomMeta = new Map<string, RoomDirectoryEntry>();
    for (const { name, entry } of roomsToFetch) {
      roomMeta.set(name, entry);
    }

    // Shared single-flight config refresher so concurrent retries never stampede WebUntis
    let refreshPromise: Promise<PageConfigCache> | null = null;
    const ensureFreshConfig = async (): Promise<PageConfigCache> => {
      if (!refreshPromise) {
        refreshPromise = getPageConfig(true).then((fresh) => {
          config = fresh;
          return fresh;
        });
      }
      return refreshPromise;
    };

    let failedRooms = 0;
    let latestImportTimestamp = config.lastImportTimestamp;

    await mapWithConcurrency(
      roomsToFetch,
      FETCH_CONCURRENCY,
      async ({ name, entry }) => {
        const storeResult = (
          roomByDate: Map<string, PeriodDetail[]>,
          importTs: number | null
        ) => {
          if (
            importTs !== null &&
            (latestImportTimestamp === null || importTs > latestImportTimestamp)
          ) {
            latestImportTimestamp = importTs;
          }
          for (const [dateKey, periods] of roomByDate) {
            let dateMap = byDateAndRoom.get(dateKey);
            if (!dateMap) {
              dateMap = new Map<string, PeriodDetail[]>();
              byDateAndRoom.set(dateKey, dateMap);
            }
            dateMap.set(name, periods);
          }
        };

        try {
          const result = await fetchSingleRoomWeek(entry, weekKey, config);
          storeResult(result.byDate, result.lastImportTimestamp);
          return;
        } catch {
          // Retry once with refreshed WebUntis session & re-resolved room metadata
          try {
            const freshCfg = await ensureFreshConfig();
            const freshEntry =
              resolveRoomMeta(
                name,
                freshCfg.roomsByName,
                freshCfg.roomsByNormalizedName
              ) ?? entry;
            await sleep(220);
            const result = await fetchSingleRoomWeek(
              freshEntry,
              weekKey,
              freshCfg
            );
            roomMeta.set(name, freshEntry);
            storeResult(result.byDate, result.lastImportTimestamp);
            return;
          } catch {
            failedRooms += 1;
          }
        }
      }
    );

    const missingCount = ALL_UNIQUE_ROOM_NAMES.length - roomsToFetch.length;
    const totalFailed = failedRooms + missingCount;
    const syncedRooms = ALL_UNIQUE_ROOM_NAMES.length - totalFailed;

    if (syncedRooms === 0) {
      pageConfigCache = null;
      throw new Error(
        `WebUntis no devolvió datos de ninguna aula (0/${ALL_UNIQUE_ROOM_NAMES.length}). Sesión reiniciada para reintentar.`
      );
    }

    const cacheEntry: WeekCacheEntry = {
      weekKey,
      fetchedAt: Date.now(),
      lastImportTimestamp: latestImportTimestamp,
      syncedRooms,
      failedRooms: totalFailed,
      roomMeta,
      byDateAndRoom,
    };

    // Only cache healthy snapshots so transient upstream errors never poison cache
    if (syncedRooms >= minHealthyRooms) {
      if (weekCache.size >= MAX_CACHED_WEEKS && !weekCache.has(weekKey)) {
        let oldestKey: string | null = null;
        let oldestTime = Infinity;
        for (const [k, v] of weekCache) {
          if (v.fetchedAt < oldestTime) {
            oldestTime = v.fetchedAt;
            oldestKey = k;
          }
        }
        if (oldestKey) weekCache.delete(oldestKey);
      }
      weekCache.set(weekKey, cacheEntry);
    } else {
      pageConfigCache = null;
    }

    return cacheEntry;
  })();

  weekInFlight.set(weekKey, fetchPromise);

  try {
    const entry = await fetchPromise;
    return { entry, cached: false };
  } catch (err) {
    // Stale-while-error: preserve last healthy cached week instead of blanking UI
    if (existing && existing.syncedRooms >= minHealthyRooms) {
      console.warn(
        `[WebUntis] Refresh falló para ${weekKey}; sirviendo última copia válida en caché.`,
        err
      );
      return { entry: existing, cached: true, staleFallback: true };
    }
    throw err;
  } finally {
    weekInFlight.delete(weekKey);
  }
}

async function fetchTeacherWeekSessions(
  teacherId: number,
  weekMonday: string
): Promise<TeacherWeekCacheEntry> {
  const cacheKey = `${teacherId}:${weekMonday}`;
  const now = Date.now();
  const cached = teacherWeekCache.get(cacheKey);
  if (cached && now - cached.fetchedAt < WEEK_CACHE_TTL_MS) {
    return cached;
  }

  const inflight = teacherWeekInFlight.get(cacheKey);
  if (inflight) return inflight;

  const promise = (async (): Promise<TeacherWeekCacheEntry> => {
    const requestTeacherJson = async (
      cfg: PageConfigCache
    ): Promise<RawWeeklyDataResponse> => {
      const params = new URLSearchParams({
        elementType: '2',
        elementId: String(teacherId),
        date: weekMonday,
        formatId: String(cfg.formatId),
      });
      const url = `${WEBUNTIS_BASE}/api/public/timetable/weekly/data?${params.toString()}`;
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Cookie: cfg.cookieHeader,
          Accept: 'application/json',
          'User-Agent': UPSTREAM_USER_AGENT,
        },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} al consultar docente ${teacherId}`);
      }
      const json = await parseJsonSafely<RawWeeklyDataResponse>(
        res,
        `docente ${teacherId}`
      );
      if (json.error || !json.data?.result?.data) {
        throw new Error(`Datos incompletos para docente ${teacherId}`);
      }
      return json;
    };

    let config = await getPageConfig(false);
    let json: RawWeeklyDataResponse;
    try {
      json = await requestTeacherJson(config);
    } catch {
      config = await getPageConfig(true);
      json = await requestTeacherJson(config);
    }

    const payload = json.data?.result?.data;
    const elementLookup = new Map<string, RawWebUntisElement>();
    for (const el of payload?.elements ?? []) {
      elementLookup.set(`${el.type}:${el.id}`, el);
    }

    const rawPeriods = payload?.elementPeriods?.[String(teacherId)] ?? [];
    const byDateNum = new Map<number, TeacherDaySession[]>();

    for (const p of rawPeriods) {
      if (!p || typeof p.date !== 'number') continue;
      const cellState = (p.cellState ?? 'STANDARD').toUpperCase();
      if (cellState === 'CANCEL' || cellState === 'FREE' || p.is?.cancelled) {
        continue;
      }

      const subjects: string[] = [];
      const groups: string[] = [];
      const rooms: string[] = [];

      for (const ref of p.elements ?? []) {
        const resolved = elementLookup.get(`${ref.type}:${ref.id}`);
        if (!resolved) continue;
        if (ref.type === 3) {
          const label = (resolved.longName || resolved.name || '').trim();
          if (label && !subjects.includes(label)) subjects.push(label);
        } else if (ref.type === 1) {
          const label = (
            resolved.alternatename ||
            resolved.longName ||
            resolved.name ||
            ''
          ).trim();
          if (label && !groups.includes(label)) groups.push(label);
        } else if (ref.type === 4) {
          const label = (resolved.name || resolved.longName || '').trim();
          if (label && !rooms.includes(label)) rooms.push(label);
        }
      }

      const rawText = (p.lessonText || p.periodText || '').trim();
      const isActivity = p.lessonCode === 'WEBUNTIS_ACTIVITY';
      const subject =
        subjects.length > 0
          ? subjects.join(' · ')
          : rawText || (isActivity ? 'Reserva / Actividad' : 'Docencia');
      const lessonType = isActivity
        ? 'Reserva / Actividad'
        : rawText || 'Docencia';

      const arr = byDateNum.get(p.date) ?? [];
      arr.push({
        id: p.id,
        startTime: p.startTime,
        endTime: p.endTime,
        startLabel: formatUntisTime(p.startTime),
        endLabel: formatUntisTime(p.endTime),
        subject,
        group: groups.join(', '),
        rooms,
        lessonType,
      });
      byDateNum.set(p.date, arr);
    }

    // Merge consecutive sessions of same subject/group/rooms/type
    for (const [dateNum, sessions] of byDateNum) {
      sessions.sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
      const merged: TeacherDaySession[] = [];
      for (const s of sessions) {
        const last = merged[merged.length - 1];
        if (
          last &&
          last.subject === s.subject &&
          last.group === s.group &&
          last.rooms.join(',') === s.rooms.join(',') &&
          last.lessonType === s.lessonType &&
          s.startTime <= last.endTime
        ) {
          last.endTime = Math.max(last.endTime, s.endTime);
          last.endLabel = formatUntisTime(last.endTime);
        } else {
          merged.push({ ...s });
        }
      }
      byDateNum.set(dateNum, merged);
    }

    const entry: TeacherWeekCacheEntry = {
      fetchedAt: Date.now(),
      sessionsByDateNum: byDateNum,
    };

    if (
      teacherWeekCache.size >= MAX_CACHED_TEACHERS &&
      !teacherWeekCache.has(cacheKey)
    ) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of teacherWeekCache) {
        if (v.fetchedAt < oldestTime) {
          oldestTime = v.fetchedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) teacherWeekCache.delete(oldestKey);
    }

    teacherWeekCache.set(cacheKey, entry);
    return entry;
  })();

  teacherWeekInFlight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    teacherWeekInFlight.delete(cacheKey);
  }
}

function buildWeekSummary(weekEntry: WeekCacheEntry): WeekDaySummary[] {
  return Array.from({ length: 6 }, (_, dayIndex) => {
    const dayIso = addDaysISO(weekEntry.weekKey, dayIndex);
    const compact = dayIso.replaceAll('-', '');
    const roomMap = weekEntry.byDateAndRoom.get(compact);

    let activeRooms = 0;
    let occupiedSlots = 0;

    if (roomMap) {
      for (const roomName of ALL_UNIQUE_ROOM_NAMES) {
        const periods = roomMap.get(roomName) ?? [];
        if (periods.length === 0) continue;

        let roomOcc = 0;
        for (const slot of TIME_SLOTS) {
          if (
            periods.some(
              (p) => p.startTime < slot.endTime && p.endTime > slot.startTime
            )
          ) {
            roomOcc += 1;
          }
        }
        if (roomOcc > 0) {
          activeRooms += 1;
          occupiedSlots += roomOcc;
        }
      }
    }

    return {
      date: dayIso,
      activeRooms,
      occupiedSlots,
    };
  });
}

function buildDayResponse(
  isoDate: string,
  weekEntry: WeekCacheEntry,
  cached: boolean,
  staleFallback = false
): DayTimetableResponse {
  const dateCompact = isoDate.replaceAll('-', '');
  const roomMap = weekEntry.byDateAndRoom.get(dateCompact);

  const grids: GridDaySchedule[] = ROOM_GROUPS.map((group) => {
    let totalOccupiedSlots = 0;
    let activeRoomsCount = 0;

    const rooms: RoomDaySchedule[] = group.rooms.map((roomName) => {
      const dirInfo = weekEntry.roomMeta.get(roomName);
      const periods = roomMap?.get(roomName) ?? [];

      const slots: SlotState[] = TIME_SLOTS.map((slot) => {
        let state: SlotState = 'free';
        for (const p of periods) {
          if (p.startTime < slot.endTime && p.endTime > slot.startTime) {
            if (p.isExam) {
              return 'exam';
            }
            state = 'occupied';
          }
        }
        return state;
      });

      const occupiedSlotsCount = slots.filter((s) => s !== 'free').length;
      if (occupiedSlotsCount > 0) {
        activeRoomsCount += 1;
        totalOccupiedSlots += occupiedSlotsCount;
      }

      return {
        name: roomName,
        longName: dirInfo?.longName ?? roomName,
        elementId: dirInfo?.id ?? null,
        capacity: dirInfo?.capacity ?? 0,
        slots,
        periods,
        occupiedSlotsCount,
      };
    });

    const totalSlots = rooms.length * TIME_SLOTS.length;
    const occupancyPercent =
      totalSlots > 0 ? Math.round((totalOccupiedSlots / totalSlots) * 100) : 0;

    return {
      id: group.id,
      shortLabel: group.shortLabel,
      title: group.title,
      subtitle: group.subtitle,
      isSpecial: Boolean(group.isSpecial),
      rooms,
      activeRoomsCount,
      occupiedSlots: totalOccupiedSlots,
      totalSlots,
      occupancyPercent,
    };
  });

  return {
    date: isoDate,
    weekKey: weekEntry.weekKey,
    centerCode: CENTER_CODE,
    centerName: CENTER_NAME,
    webUntisUrl: `${WEBUNTIS_BASE}/?date=${encodeURIComponent(isoDate)}#/basic/timetablePublic`,
    lastUpdated: new Date(weekEntry.fetchedAt).toISOString(),
    lastImportTimestamp: weekEntry.lastImportTimestamp,
    syncedRooms: weekEntry.syncedRooms,
    totalRooms: ALL_UNIQUE_ROOM_NAMES.length,
    failedRooms: weekEntry.failedRooms,
    cached,
    staleFallback,
    weekSummary: buildWeekSummary(weekEntry),
    grids,
  };
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  const PORT = Number(process.env.PORT) || 3000;

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      center: CENTER_CODE,
      departmentId: pageConfigCache?.departmentId ?? lastKnownDepartmentId,
      formatId: pageConfigCache?.formatId ?? null,
      matchedRooms: pageConfigCache
        ? countMatchedTargetRooms(
            pageConfigCache.roomsByName,
            pageConfigCache.roomsByNormalizedName
          )
        : 0,
      targetRooms: ALL_UNIQUE_ROOM_NAMES.length,
      cachedWeeks: weekCache.size,
      lastImportTimestamp: pageConfigCache?.lastImportTimestamp ?? null,
    });
  });

  app.get('/api/timetable', async (req, res) => {
    const rawDate =
      typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const forceRefresh =
      req.query.refresh === '1' ||
      req.query.refresh === 'true' ||
      req.query.force === '1' ||
      req.query.force === 'true';

    const targetDate = rawDate || getTodayMadridISO();

    if (!isValidISODate(targetDate)) {
      res.status(400).json({
        error:
          'Formato de fecha no válido. Utiliza AAAA-MM-DD (entre 2020 y 2035).',
      });
      return;
    }

    try {
      const weekKey = getMondayKey(targetDate);
      const { entry, cached, staleFallback } = await fetchWeekData(
        weekKey,
        forceRefresh
      );

      const responsePayload = buildDayResponse(
        targetDate,
        entry,
        cached,
        staleFallback
      );

      res.setHeader('Cache-Control', 'no-store');
      res.json(responsePayload);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Error al consultar los horarios públicos de WebUntis.';
      console.error('[WebUntis API Error]', message);
      res.status(502).json({
        error:
          'No se pudo conectar con WebUntis en este momento. Inténtalo de nuevo.',
      });
    }
  });

  app.get('/api/teacher-schedule', async (req, res) => {
    const rawTeacherId =
      typeof req.query.teacherId === 'string' ? req.query.teacherId.trim() : '';
    const rawDate =
      typeof req.query.date === 'string' ? req.query.date.trim() : '';

    if (!/^\d{1,8}$/.test(rawTeacherId) || Number(rawTeacherId) <= 0) {
      res.status(400).json({ error: 'Identificador de docente no válido.' });
      return;
    }

    if (!isValidISODate(rawDate)) {
      res.status(400).json({ error: 'Fecha no válida.' });
      return;
    }

    const teacherId = Number(rawTeacherId);

    try {
      const config = await getPageConfig(false);
      const weekMonday = getMondayKey(rawDate);
      const entry = await fetchTeacherWeekSessions(teacherId, weekMonday);
      const dateNum = isoToDateNum(rawDate);
      const sessions = entry.sessionsByDateNum.get(dateNum) ?? [];

      const teacher = config.teachersById.get(teacherId) ?? {
        id: teacherId,
        code: String(teacherId),
        fullName: `Docente #${teacherId}`,
      };

      const payload: TeacherScheduleResponse = {
        date: rawDate,
        teacher,
        sessions,
      };

      res.setHeader('Cache-Control', 'no-store');
      res.json(payload);
    } catch (err) {
      console.error('[WebUntis Teacher Error]', err);
      res.status(502).json({
        error: 'No se pudo consultar el horario del profesor en WebUntis.',
      });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Ruta de API no encontrada.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`EIB 306 Horarios server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
