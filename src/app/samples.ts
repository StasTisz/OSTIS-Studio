import infosecKbUrl from './samples/infosec_kb.scs?url';
import infosecSetOntoUrl from './samples/infosec_set_theoretic_ontology.gwf?url';
import infosecStructSpecUrl from './samples/infosec_structural_specification.gwf?url';
import infosecTemplatesUrl from './samples/infosec_templates.scs?url';
import krVariant100EnScsUrl from './samples/kr_variant_100_en.scs?url';
import krVariant100GwfUrl from './samples/kr_variant_100.gwf?url';
import krVariant100ScsUrl from './samples/kr_variant_100.scs?url';
import krVariant100SyntaxErrorScsUrl from './samples/kr_variant_100_syntax_error.scs?url';
import {
  BUILTIN_SAMPLE_CATALOG,
  attachSampleUrls,
  fetchSampleBytes,
  type BuiltinSample,
  type BuiltinSampleMeta,
} from './sampleCatalog.ts';

export { BUILTIN_SAMPLE_CATALOG, attachSampleUrls, fetchSampleBytes, type BuiltinSample, type BuiltinSampleMeta };

const SAMPLE_URLS: Readonly<Record<string, string>> = {
  'kr_variant_100.gwf': krVariant100GwfUrl,
  'kr_variant_100.scs': krVariant100ScsUrl,
  'kr_variant_100_en.scs': krVariant100EnScsUrl,
  'kr_variant_100_syntax_error.scs': krVariant100SyntaxErrorScsUrl,
  'infosec_structural_specification.gwf': infosecStructSpecUrl,
  'infosec_set_theoretic_ontology.gwf': infosecSetOntoUrl,
  'infosec_kb.scs': infosecKbUrl,
  'infosec_templates.scs': infosecTemplatesUrl,
};

/** Catalog of built-in OSTIS 0.10 and MOIS examples exposed in the File menu. */
export const BUILTIN_SAMPLES: readonly BuiltinSample[] = attachSampleUrls(BUILTIN_SAMPLE_CATALOG, SAMPLE_URLS);
