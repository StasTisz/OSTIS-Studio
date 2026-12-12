import infosecKbUrl from './samples/infosec_kb.scs?url';
import infosecSetOntoUrl from './samples/infosec_set_theoretic_ontology.gwf?url';
import infosecStructSpecUrl from './samples/infosec_structural_specification.gwf?url';
import infosecTemplatesUrl from './samples/infosec_templates.scs?url';
import krVariant100EnScsUrl from './samples/kr_variant_100_en.scs?url';
import krVariant100GwfUrl from './samples/kr_variant_100.gwf?url';
import krVariant100ScsUrl from './samples/kr_variant_100.scs?url';
import krVariant100SyntaxErrorScsUrl from './samples/kr_variant_100_syntax_error.scs?url';

/** Descriptor for a built-in `.gwf` or `.scs` example bundled via Vite static asset URLs. */
export interface BuiltinSample {
  readonly id: string;
  readonly label: string;
  readonly fileName: string;
  readonly format: 'gwf' | 'scs';
  readonly url: string;
}

/** Catalog of built-in OSTIS 0.10 and MOIS examples exposed in the File menu. */
export const BUILTIN_SAMPLES: readonly BuiltinSample[] = [
  {
    id: 'kr_variant_100_gwf',
    label: 'КР МОИС · Вариант 100 (GWF, эталон SCg)',
    fileName: 'kr_variant_100.gwf',
    format: 'gwf',
    url: krVariant100GwfUrl,
  },
  {
    id: 'kr_variant_100_scs',
    label: 'КР МОИС · Вариант 100 (SCs → авто-SCg)',
    fileName: 'kr_variant_100.scs',
    format: 'scs',
    url: krVariant100ScsUrl,
  },
  {
    id: 'kr_variant_100_en_scs',
    label: 'КР МОИС · Вариант 100 (SCs, English)',
    fileName: 'kr_variant_100_en.scs',
    format: 'scs',
    url: krVariant100EnScsUrl,
  },
  {
    id: 'kr_variant_100_syntax_error_scs',
    label: 'КР МОИС · Пример с синтаксической ошибкой (SCs)',
    fileName: 'kr_variant_100_syntax_error.scs',
    format: 'scs',
    url: krVariant100SyntaxErrorScsUrl,
  },
  {
    id: 'infosec_structural_specification',
    label: 'ИБ · Структурная спецификация (GWF)',
    fileName: 'infosec_structural_specification.gwf',
    format: 'gwf',
    url: infosecStructSpecUrl,
  },
  {
    id: 'infosec_set_theoretic_ontology',
    label: 'ИБ · Теоретико-множественная онтология (GWF)',
    fileName: 'infosec_set_theoretic_ontology.gwf',
    format: 'gwf',
    url: infosecSetOntoUrl,
  },
  {
    id: 'infosec_kb',
    label: 'ИБ · База знаний (SCs → авто-SCg)',
    fileName: 'infosec_kb.scs',
    format: 'scs',
    url: infosecKbUrl,
  },
  {
    id: 'infosec_templates',
    label: 'ИБ · Поисковые шаблоны (SCs → авто-SCg)',
    fileName: 'infosec_templates.scs',
    format: 'scs',
    url: infosecTemplatesUrl,
  },
];

/** Fetches raw bytes for a bundled sample URL, throwing on non-2xx HTTP responses. */
export async function fetchSampleBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Не удалось загрузить пример (${response.status})`);
  }
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}
