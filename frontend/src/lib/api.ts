import { getToken, clearToken } from './auth';

// In production (single origin), API calls are relative ('').
// In development, Vite dev proxy routes /api to the backend.
// In production build, if VITE_API_URL points to localhost/127.0.0.1, it is ignored
// to prevent breaking client requests on remote devices.
const rawBase = (import.meta.env?.VITE_API_URL ?? '').trim();
const isLocalhost = rawBase.includes('localhost') || rawBase.includes('127.0.0.1');
const BASE = (import.meta.env?.PROD && isLocalhost) ? '' : rawBase;

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

export class NetworkError extends Error {
  constructor() {
    super('Нет соединения с сервером');
    this.name = 'NetworkError';
  }
}

async function request<T>(
  path: string,
  options: RequestInit = {},
  skipAuth = false,
): Promise<T> {
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string>),
  };
  if (!skipAuth) {
    const token = getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
  }
  if (!(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }

  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { ...options, headers });
  } catch {
    throw new NetworkError();
  }

  if (res.status === 401 && !skipAuth) {
    clearToken();
    window.dispatchEvent(new Event('bovid:session-expired'));
    throw new ApiError(401, 'Сессия истекла');
  }

  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let code: string | undefined;
    try {
      const body = await res.json();
      const detail = body?.detail;
      const errorCode = detail?.error ?? body?.error?.code ?? body?.error;
      if (typeof errorCode === 'string') code = errorCode;
      msg = body?.error?.message ?? detail?.message ?? (typeof detail === 'string' ? detail : Array.isArray(detail) ? detail.map((d: {msg?: string}) => d.msg).join('; ') : body?.message) ?? msg;
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, msg, code);
  }

  if (res.status === 204) return undefined as unknown as T;
  return res.json() as Promise<T>;
}

// ---- Auth ----
export interface User {
  id: string;
  username: string;
  role: string;
}

export function login(username: string, password: string): Promise<{ token: string; user: User }> {
  return request('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  }, true);
}

export function getMe(): Promise<User> {
  return request('/api/auth/me');
}

export function logout(): Promise<unknown> {
  return request('/api/auth/logout', { method: 'POST' });
}

// ---- Imports ----
export interface ImportSummary {
  isActive?: boolean;
  reused?: boolean;
  submittedFileName?: string;
  requiresReprocessing: boolean;
  id: string;
  filename: string;
  importedAt: string;
  status: string;
  counts: Record<string, number>;
  perSheet: Record<string, Record<string, number>>;
}

export function importFile(file: File, reprocess = false): Promise<ImportSummary> {
  const fd = new FormData();
  fd.append('file', file);
  return request<RawImport>(`/api/imports?reprocess=${reprocess}`, { method: 'POST', body: fd }).then(formatImport);
}

type RawImport = { isActive?:boolean; reused?: boolean; submittedFileName?: string; requiresReprocessing?: boolean; importId: string; fileName: string; importedAt: string; status: string; counts: Record<string, number> & { perSheet?: ImportSummary['perSheet'] } };
function formatImport(raw: RawImport): ImportSummary {
  return { isActive:raw.isActive, reused: raw.reused, submittedFileName: raw.submittedFileName, requiresReprocessing: raw.requiresReprocessing ?? false, id: raw.importId, filename: raw.fileName, importedAt: raw.importedAt, status: raw.status, counts: raw.counts, perSheet: raw.counts.perSheet ?? {} };
}

export interface ImportPreview {
  previewId: string; status: 'ready' | 'activated'; fileName: string; baseImportId: string | null;
  expiresAt: string; activeImportId?: string | null; summary: ImportSummary; result?: ImportSummary;
  delta: {before:number;after:number;added:number;removed:number};
}
type RawPreview = Omit<ImportPreview,'summary'|'result'> & {summary:RawImport;result?:RawImport};
function formatPreview(raw: RawPreview): ImportPreview {
  return {...raw,summary:{...formatImport(raw.summary),filename:raw.fileName},result:raw.result ? formatImport(raw.result) : undefined};
}
export function previewImportFile(file: File, reprocess = false): Promise<ImportPreview> {
  const fd = new FormData(); fd.append('file',file);
  return request<RawPreview>(`/api/import-previews?reprocess=${reprocess}`,{method:'POST',body:fd}).then(formatPreview);
}
export function getImportPreview(id: string): Promise<ImportPreview> {
  return request<RawPreview>('/api/import-previews/'+encodeURIComponent(id)).then(formatPreview);
}
export function confirmImportPreview(id: string): Promise<ImportSummary> {
  return request<RawImport>('/api/import-previews/'+encodeURIComponent(id)+'/activate',{method:'POST'}).then(formatImport);
}
export function activateImport(id: string, expectedActiveImportId: string | null): Promise<unknown> {
  return request('/api/imports/'+encodeURIComponent(id)+'/activate',{method:'POST',body:JSON.stringify({expectedActiveImportId})});
}
export function getImports(): Promise<ImportSummary[]> {
  return request<{ items: RawImport[] }>('/api/imports').then(r => r.items.map(formatImport));
}

export function getImport(id: string): Promise<ImportSummary> {
  return request<RawImport>(`/api/imports/${id}`).then(formatImport);
}

// ---- Animals ----
export interface AnimalListItem {
  id: string;
  inventoryNumber: string | null;
  inj: string | null;
  name: string | null;
  sex: string | null;
  statusCategory: 'active' | 'exited' | 'unknown';
  currentGroup: string | null;
  missing: string[];
  status: string;
}

export interface AnimalListResponse {
  items: AnimalListItem[];
  total: number;
  limit: number;
  offset: number;
  asOfDate: string;
  importId: string | null;
}

export interface HerdSummary {
  importId: string | null;
  dataAsOf: string | null;
  asOfDate: string;
  timezone: string;
  animals: { total: number; active: number; exited: number; unknown: number; incomplete: number; needsReview: number; withoutHistory: number };
  groups: { name: string; count: number }[];
  unassignedEvents: number;
  attention: Record<string, number>;
}

export function getHerdSummary(params: {as_of?: string; import_id?: string} = {}): Promise<HerdSummary> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) query.set(key, value);
  }
  return request(`/api/herd/summary?${query}`);
}

export function getAnimals(params: {
  search?: string;
  status?: string;
  group?: string;
  problem?: string;
  limit?: number;
  offset?: number;
  import_id?: string;
  as_of?: string;
  incomplete?: boolean;
  needs_review?: boolean;
  without_history?: boolean;
}): Promise<AnimalListResponse> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') q.set(k, String(v));
  }
  return request(`/api/animals?${q}`);
}

export interface AnimalPassport {
  id: string;
  inSelectedRegistry?: boolean;
  fieldVersion: string;
  registrySources?: Array<{id:number;sheet:string;row:number}>;
  parentReferences?: Record<'mother' | 'father', { raw: string | null; display: string | null; status: string; candidateCount: number; confirmed: boolean; candidates: Array<{id:string;label:string;kind:string}> }>;
  identity: {
    inventoryNumber: string | null;
    inj: string | null;
    name: string | null;
    sex: string | null;
    breed: string | null;
    birthDate: string | null;
    mother: string | null;
    father: string | null;
    currentGroup: string | null;
    corrections?: Array<{ field: string; value: string | null; updated_at: string; updated_by: string; note: string }>;
    conflicts?: Record<string, unknown[]>;
  };
  computedState: {
    statusCategory: string;
    currentGroup: string | null;
    status: string;
    asOfDate: string;
    contradictions: string[];
    historicalNote?: string | null;
    lastMovement: { date: string; fromGroup: string | null; toGroup: string } | null;
    exitDetails: { date: string; exitType: string | null; reason: string | null } | null;
  };
  identifiers: Array<{ type: string; value: string; importId: string }>;
  completeness: { status: string; missing: string[] };
  problems: Problem[];
  events?: EventItem[];
}

export function getAnimal(id: string, params?: { import_id?: string; as_of?: string }): Promise<AnimalPassport> {
  const q = new URLSearchParams();
  if (params?.import_id) q.set('import_id', params.import_id);
  if (params?.as_of) q.set('as_of', params.as_of);
  return request(`/api/animals/${id}?${q}`);
}

// ---- Events ----
export interface EventSource {
  sheet: string;
  row: number;
  sourceRowId: string;
  kind: string;
}

export interface EventItem {
  id: string;
  type: string;
  date: string | null;
  rawDate: string | null;
  data: Record<string, unknown>;
  source: EventSource | null;
  resolutionStatus: string;
  resolutionMethod: string | null;
  createdBy: string | null;
  createdAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolutionOrigin?: { decisionId: number; applicationMethod: string; resolvedBy: string | null; resolvedAt: string | null; resolutionNote?: string | null } | null;
  animalId?: string;
  recordStatus?: 'active' | 'cancelled';
  version?: number;
  cancellationNote?: string | null;
}

export interface EventListResponse {
  items: EventItem[];
  total: number;
}

export interface LactationPeriod {
  id: string; number: number | null; startDate: string; nextCalvingDate: string | null;
  testCount: number; validMeasurementCount: number; averageMilkKg: number | null; maxMilkKg: number | null;
  firstTestDate: string | null; lastTestDate: string | null; excludedMetricCount: number;
  warnings: string[]; calvingEvents: EventItem[];
}
export interface LactationResponse {
  animalId: string; importId: string; asOfDate: string; selectedPeriodId: string;
  periods: LactationPeriod[];
  items: Array<{event: EventItem; milkKg: number | null; metricStatus: string; recordedDim: number | null; calculatedDim: number | null; reason: string | null; associationMethod?: string}>;
  total: number; limit: number; offset: number; testCount: number; assignedCount: number; unassignedCount: number;
  undatedCalvingCount: number; unassignedReasons: Record<string,number>; applicability: string;
}
export function getLactations(id: string, params: {import_id?:string;as_of?:string;period_id?:string;limit:number;offset:number}): Promise<LactationResponse> {
  const q=new URLSearchParams()
  for (const [key,value] of Object.entries(params)) if (value!==undefined) q.set(key,String(value))
  return request('/api/animals/'+encodeURIComponent(id)+'/lactations?'+q)
}

export function getAnimalEvents(
  animalId: string,
  params?: { import_id?: string; event_type?: string; event_types?: readonly string[]; as_of?: string; limit?: number; offset?: number; newest_first?: boolean; include_cancelled?: boolean },
): Promise<EventListResponse> {
  const q = new URLSearchParams();
  if (params) {
    const { event_types, ...options } = params;
    for (const [k, v] of Object.entries(options)) {
      if (v !== undefined) q.set(k, String(v));
    }
    if (event_types?.length) q.set('event_types', event_types.join(','));
  }
  return request(`/api/animals/${animalId}/events?${q}`);
}

export interface EventChangeReason {
  version: number;
  note: string;
}

export interface EventCorrection extends EventChangeReason {
  date?: string;
  animalId?: string;
  data?: Record<string, string | number | boolean | null>;
}

export interface EventRevision {
  version: number;
  action: string;
  changedBy: string;
  changedAt: string;
  note: string;
  before: EventItem;
  after: EventItem;
}

export interface EventChangeHistory {
  event: EventItem;
  revisions: EventRevision[];
}

export function correctEvent(id: string | number, body: EventCorrection): Promise<EventItem> {
  return request('/api/events/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify(body) });
}

export function cancelEvent(id: string | number, body: EventChangeReason): Promise<EventItem> {
  return request('/api/events/' + encodeURIComponent(id) + '/cancel', { method: 'POST', body: JSON.stringify(body) });
}

export function getEventHistory(id: string | number): Promise<EventChangeHistory> {
  return request('/api/events/' + encodeURIComponent(id) + '/history');
}

export function createEvent(body: Record<string, unknown>, operationKey?: string): Promise<EventItem> {
  return request('/api/events', { method: 'POST', body: JSON.stringify(body),
    headers: operationKey ? { 'Idempotency-Key': operationKey } : undefined });
}

export function rebindEvent(eventId: string, animalId: string, note?: string): Promise<unknown> {
  return request(`/api/events/${eventId}/rebind`, {
    method: 'POST',
    body: JSON.stringify({ animalId, note: note ?? '' }),
  });
}

// ---- Problems ----
export interface Problem {
  id: string;
  code: string;
  severity: string;
  message: string;
  animalId: string | null;
  importId: string | null;
  eventId?: string | null;
  resolvedAt: string | null;
  source: { sheet: string | null; row: number | null; sourceRowId: number | string | null };
  resolvedBy?: string | null;
  resolutionNote?: string | null;
  details?: Record<string, unknown>;
}

export interface ProblemListResponse {
  relatedTreatmentCount?: number | null;
  items: Problem[];
  total: number;
  groups?: { code: string; sheet: string | null; count: number; referenceCount: number; reason: string | null }[];
}

export interface ResolutionDecision {
  id: number;
  animal: Pick<AnimalListItem, 'id' | 'inventoryNumber' | 'name' | 'inj'>;
  resolvedBy: string;
  resolvedAt: string;
  resolutionNote: string | null;
}

export type MilkRestrictionStatus = 'restricted' | 'needs_review' | 'no_recorded_restriction';

export interface MilkFacts {
  treatment_completed: boolean | null;
  last_administration_at: string | null;
  milk_withhold_days: number | null;
  milk_restriction_until: string | null;
  withdrawal_note: string | null;
}

export interface MilkTreatment {
  eventId: number;
  eventVersion: number;
  reviewVersion: number;
  date: string | null;
  drug: string | null;
  diagnosis: string | null;
  status: MilkRestrictionStatus;
  reason: string;
  waitingDays: number | null;
  lastAdministrationAt: string | null;
  treatmentCompleted: boolean | null;
  until: string | null;
  calculationMethod?: 'veterinarian_recorded_end' | 'confirmed_last_administration_plus_recorded_period';
  basis: string | null;
  confirmedBy: string | null;
  source: { kind: string; sheet: string | null; row: number | null; sourceRowId: number | string | null };
  review: { revision: number; reviewedBy: string; reviewedAt: string } | null;
}

interface MilkRestriction {
  status: MilkRestrictionStatus;
  until: string | null;
  hasUncertainty: boolean;
  treatments: MilkTreatment[];
  treatmentCount: number;
}

export interface AnimalMilkRestriction extends MilkRestriction {
  animalId: string;
  importId: string | null;
  at: string;
  timezone: string;
}

export interface MilkRestrictionRow extends MilkRestriction {
  id: string;
  inventoryNumber: string | null;
  inj: string | null;
  name: string | null;
  currentGroup: string | null;
  restrictionAt?: string;
}

export interface MilkRestrictionList {
  items: MilkRestrictionRow[];
  total: number;
  counts: Record<MilkRestrictionStatus, number>;
  importId: string | null;
  at: string;
  timezone: string;
  unassignedTreatments: number;
}

export interface MilkRestrictionListParams {
  at?: string;
  date_from?: string;
  date_to?: string;
  import_id?: string;
  search?: string;
  status?: MilkRestrictionStatus;
  attention_only?: boolean;
  group?: string;
  include_exited?: boolean;
  limit?: number;
  offset?: number;
}

export function getMilkRestrictions(params: MilkRestrictionListParams): Promise<MilkRestrictionList> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return request('/api/milk-restrictions?' + query);
}

export type OperatorHealthMetric = 'treatments' | 'restrictions';
export type OperatorHealthPoint = { date: string } & Record<OperatorHealthMetric, number>;
export interface OperatorHealthTrend {
  importId: string | null;
  from: string;
  to: string;
  at: string;
  points: OperatorHealthPoint[];
  totals: Record<OperatorHealthMetric, number>;
  activeAtCutoff: number;
  details?: {
    from: string;
    to: string;
    total: number;
    offset: number;
    limit: number;
    reasons: { code: string; count: number }[];
    needsReview: number;
    unassignedTreatments: number;
    items: {
      animal: Pick<AnimalListItem, 'id' | 'inventoryNumber' | 'inj' | 'name' | 'currentGroup'>;
      records: (Pick<MilkTreatment, 'eventId' | 'date' | 'diagnosis' | 'drug' | 'basis' | 'until' | 'calculationMethod' | 'reason'> & {
        restrictionAt?: string;
      })[];
    }[];
  };
}

export function getOperatorHealthTrend(params: {
  days: number; as_of?: string; import_id?: string; metric?: OperatorHealthMetric;
  day?: string; offset?: number; limit?: number;
}): Promise<OperatorHealthTrend> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return request('/api/operator/health-trend?' + query);
}

export function getAnimalMilkRestrictions(id: string, params?: { import_id?: string; at?: string }): Promise<AnimalMilkRestriction> {
  const query = new URLSearchParams();
  if (params?.import_id) query.set('import_id', params.import_id);
  if (params?.at) query.set('at', params.at);
  return request('/api/animals/' + encodeURIComponent(id) + '/milk-restrictions?' + query);
}

export function reviewMilkTreatment(id: number, body: MilkFacts & { eventVersion: number; reviewVersion: number }): Promise<{ reviewVersion: number }> {
  return request('/api/events/' + encodeURIComponent(id) + '/milk-review', { method: 'POST', body: JSON.stringify(body) });
}

export function getProblems(params: {
  unassigned_treatments?: boolean;
  as_of?: string;
  code?: string;
  codes?: string;
  severity?: string;
  import_id?: string;
  animal_id?: string;
  sheet?: string;
  status?: 'open' | 'resolved';
  reason?: string;
  limit?: number;
  offset?: number;
}): Promise<ProblemListResponse> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') q.set(k, String(v));
  }
  return request<ProblemListResponse>(`/api/problems?${q}`);
}

export function getProblemResolutionHistory(problemId: string): Promise<{ items: ResolutionDecision[] }> {
  return request(`/api/problems/${encodeURIComponent(problemId)}/resolution-history`);
}

export function resolveProblem(problemId: string, animalId: string, note?: string): Promise<unknown> {
  return request(`/api/problems/${problemId}/resolution`, {
    method: 'POST',
    body: JSON.stringify({ animalId, note: note ?? '' }),
  });
}

// ---- Source rows ----
export interface SourceRow {
  id: string;
  importId: string;
  sheet: string;
  physicalRow: number;
  values: Record<string, unknown>;
}

export function getSourceRow(id: string): Promise<SourceRow> {
  return request(`/api/source-rows/${id}`);
}

export function correctFields(id: string, fields: Record<string, string | null>, note: string, fieldVersion: string): Promise<unknown> {
  return request(`/api/animals/${id}/fields`, { method: 'PATCH', body: JSON.stringify({ fields, note, fieldVersion }) });
}
