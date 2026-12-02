import sunSystemUrl from '../../standards/gwf-samples/sun_system.gwf?url';
import sunPlanetsUrl from '../../standards/gwf-samples/sun_planets.gwf?url';
import mercuryUrl from '../../standards/gwf-samples/mercury.gwf?url';
import venusUrl from '../../standards/gwf-samples/venus.gwf?url';
import test2Url from '../../standards/gwf-samples/test2.gwf?url';

export interface BuiltinSample {
  readonly id: string;
  readonly label: string;
  readonly fileName: string;
  readonly url: string;
}

export const BUILTIN_SAMPLES: readonly BuiltinSample[] = [
  { id: 'sun_system', label: 'Солнечная система', fileName: 'sun_system.gwf', url: sunSystemUrl },
  { id: 'sun_planets', label: 'Планеты Солнечной системы', fileName: 'sun_planets.gwf', url: sunPlanetsUrl },
  { id: 'mercury', label: 'Меркурий', fileName: 'mercury.gwf', url: mercuryUrl },
  { id: 'venus', label: 'Венера', fileName: 'venus.gwf', url: venusUrl },
  { id: 'test2', label: 'Все типы SCg (тест)', fileName: 'test2.gwf', url: test2Url },
];

export async function fetchSampleBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Не удалось загрузить пример (${response.status})`);
  }
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}
