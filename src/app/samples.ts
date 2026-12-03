import solarSystemUrl from './samples/solar_system.gwf?url';
import subjectDomainUrl from './samples/subject_domain_astronomy.scs?url';
import universityBsuirUrl from './samples/university_bsuir.scs?url';
import searchTemplateUrl from './samples/search_template.scs?url';
import scgAlphabetUrl from './samples/scg_alphabet_010.gwf?url';

export interface BuiltinSample {
  readonly id: string;
  readonly label: string;
  readonly fileName: string;
  readonly format: 'gwf' | 'scs';
  readonly url: string;
}

export const BUILTIN_SAMPLES: readonly BuiltinSample[] = [
  {
    id: 'solar_system',
    label: 'Солнечная система (OSTIS 0.10)',
    fileName: 'solar_system.gwf',
    format: 'gwf',
    url: solarSystemUrl,
  },
  {
    id: 'subject_domain',
    label: 'Предметная область (SCs → SCg)',
    fileName: 'subject_domain_astronomy.scs',
    format: 'scs',
    url: subjectDomainUrl,
  },
  {
    id: 'university_bsuir',
    label: 'Университет БГУИР (SCs → SCg)',
    fileName: 'university_bsuir.scs',
    format: 'scs',
    url: universityBsuirUrl,
  },
  {
    id: 'search_template',
    label: 'Поисковый шаблон (ScTemplate)',
    fileName: 'search_template.scs',
    format: 'scs',
    url: searchTemplateUrl,
  },
  {
    id: 'scg_alphabet',
    label: 'Алфавит SCg (OSTIS 0.10)',
    fileName: 'scg_alphabet_010.gwf',
    format: 'gwf',
    url: scgAlphabetUrl,
  },
];

export async function fetchSampleBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Не удалось загрузить пример (${response.status})`);
  }
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}
