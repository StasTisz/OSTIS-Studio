/** Pure metadata descriptor for a built-in `.gwf` or `.scs` example (bundler-free for Node tests). */
export interface BuiltinSampleMeta {
  readonly id: string;
  readonly label: string;
  readonly fileName: string;
  readonly format: 'gwf' | 'scs';
}

/** Descriptor for a built-in `.gwf` or `.scs` example bundled via Vite static asset URLs. */
export interface BuiltinSample extends BuiltinSampleMeta {
  readonly url: string;
}

/** Minimal Fetch API response shape required by `fetchSampleBytes`. */
export interface SampleFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Injectable fetch function signature for `fetchSampleBytes`. */
export type SampleFetchFn = (url: string, init?: { readonly signal?: AbortSignal }) => Promise<SampleFetchResponse>;

/** Pure catalog metadata of built-in OSTIS 0.10 and MOIS examples exposed in the File menu. */
export const BUILTIN_SAMPLE_CATALOG: readonly BuiltinSampleMeta[] = [
  {
    id: 'kr_variant_100_gwf',
    label: 'КР МОИС · Вариант 100 (GWF, эталон SCg)',
    fileName: 'kr_variant_100.gwf',
    format: 'gwf',
  },
  {
    id: 'kr_variant_100_scs',
    label: 'КР МОИС · Вариант 100 (SCs → авто-SCg)',
    fileName: 'kr_variant_100.scs',
    format: 'scs',
  },
  {
    id: 'kr_variant_100_en_scs',
    label: 'КР МОИС · Вариант 100 (SCs, English)',
    fileName: 'kr_variant_100_en.scs',
    format: 'scs',
  },
  {
    id: 'kr_variant_100_syntax_error_scs',
    label: 'КР МОИС · Пример с синтаксической ошибкой (SCs)',
    fileName: 'kr_variant_100_syntax_error.scs',
    format: 'scs',
  },
  {
    id: 'infosec_structural_specification',
    label: 'ИБ · Структурная спецификация (GWF)',
    fileName: 'infosec_structural_specification.gwf',
    format: 'gwf',
  },
  {
    id: 'infosec_set_theoretic_ontology',
    label: 'ИБ · Теоретико-множественная онтология (GWF)',
    fileName: 'infosec_set_theoretic_ontology.gwf',
    format: 'gwf',
  },
  {
    id: 'infosec_kb',
    label: 'ИБ · База знаний (SCs → авто-SCg)',
    fileName: 'infosec_kb.scs',
    format: 'scs',
  },
  {
    id: 'infosec_templates',
    label: 'ИБ · Поисковые шаблоны (SCs → авто-SCg)',
    fileName: 'infosec_templates.scs',
    format: 'scs',
  },
];

/** Binds static asset URLs onto pure `BUILTIN_SAMPLE_CATALOG` metadata, rejecting missing entries. */
export function attachSampleUrls(
  catalog: readonly BuiltinSampleMeta[],
  urlsByFileName: Readonly<Record<string, string>>,
): readonly BuiltinSample[] {
  return catalog.map((entry) => {
    const url = Object.hasOwn(urlsByFileName, entry.fileName) ? urlsByFileName[entry.fileName] : undefined;
    if (url === undefined || url.trim() === '') {
      throw new Error(`Missing bundled asset URL for sample "${entry.fileName}"`);
    }
    return { ...entry, url };
  });
}

/** Fetches raw bytes for a bundled sample URL, throwing on non-2xx HTTP responses or network failures. */
export async function fetchSampleBytes(
  url: string,
  fetchImpl: SampleFetchFn = (input, init) =>
    init !== undefined ? globalThis.fetch(input, init) : globalThis.fetch(input),
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const response = signal !== undefined ? await fetchImpl(url, { signal }) : await fetchImpl(url);
  if (!response.ok) {
    throw new Error(`Не удалось загрузить пример (${response.status})`);
  }
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}
