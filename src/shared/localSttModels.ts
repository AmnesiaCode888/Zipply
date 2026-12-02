export type LocalSttEngineKind = 'onnx-asr' | 'faster-whisper'

export interface LocalSttModelCatalogEntry {
  id: string
  repoId: string
  engine: LocalSttEngineKind
  /** Model identifier used internally by python local-stt-server / onnx-asr */
  runtimeId: string
  /** Non-empty for onnx-asr models stored directly in `<modelsDir>/<localFolder>` */
  localFolder?: string
  /** Expected files inside `<modelsDir>/<localFolder>` for an intact ONNX bundle */
  requiredFiles?: readonly string[]
  label: string
  badge: string
  sizeMb: number
  description: string
  latencyLabel: string
  languagesLabel: string
  accuracyLabel: string
  supportsDictionary: boolean
  tier: 'primary' | 'more'
  recommended?: boolean
}

export interface LocalSttModelStatus extends LocalSttModelCatalogEntry {
  installed: boolean
  downloading: boolean
}

export interface LocalSttDownloadProgress {
  modelId: string
  repoId: string
  status: 'downloading' | 'completed' | 'error'
  percent: number
  downloadedMb: number
  totalMb: number
  error?: string
}

export const LOCAL_STT_MODEL_CATALOG: readonly LocalSttModelCatalogEntry[] = [
  {
    id: 'gigaam-v4',
    repoId: 'istupakov/gigaam-v4-onnx',
    engine: 'onnx-asr',
    runtimeId: 'gigaam-v4-e2e-rnnt',
    localFolder: 'gigaam-v4-e2e-rnnt',
    requiredFiles: [
      'config.json',
      'v4_rnnt_encoder.int8.onnx',
      'v4_rnnt_e2e_decoder.int8.onnx',
      'v4_rnnt_e2e_joint.int8.onnx',
      'v4_rnnt_e2e_vocab.txt'
    ],
    label: 'GigaAM v4',
    badge: 'Рекомендуется',
    sizeMb: 250,
    description: 'Русский и английский с пунктуацией, быстрая ONNX-модель',
    latencyLabel: 'Меньше 1 с',
    languagesLabel: 'RU + EN',
    accuracyLabel: 'Новая v4 (RU + EN)',
    supportsDictionary: false,
    tier: 'primary',
    recommended: true
  },
  {
    id: 'gigaam-v3',
    repoId: 'istupakov/gigaam-v3-onnx',
    engine: 'onnx-asr',
    runtimeId: 'gigaam-v3-e2e-rnnt',
    localFolder: 'gigaam-v3-e2e-rnnt',
    requiredFiles: [
      'config.json',
      'v3_e2e_rnnt_encoder.int8.onnx',
      'v3_e2e_rnnt_decoder.int8.onnx',
      'v3_e2e_rnnt_joint.int8.onnx',
      'v3_e2e_rnnt_vocab.txt'
    ],
    label: 'GigaAM v3',
    badge: 'Русский · ONNX',
    sizeMb: 230,
    description: 'Русский, с пунктуацией. Небольшая загрузка',
    latencyLabel: 'Меньше 1 с',
    languagesLabel: 'Russian',
    accuracyLabel: '1 из 19 (RU)',
    supportsDictionary: false,
    tier: 'primary'
  },
  {
    id: 'faster-whisper-large-v3-turbo',
    repoId: 'deepdml/faster-whisper-large-v3-turbo-ct2',
    engine: 'faster-whisper',
    runtimeId: 'deepdml/faster-whisper-large-v3-turbo-ct2',
    label: 'Whisper large-v3-turbo',
    badge: 'Универсальная · GPU',
    sizeMb: 1545,
    description: 'Почти любой язык, и читает ваш словарь',
    latencyLabel: '0.6–2 с',
    languagesLabel: '42',
    accuracyLabel: 'Высокая RU + EN',
    supportsDictionary: true,
    tier: 'primary'
  },
  {
    id: 'parakeet-v3',
    repoId: 'istupakov/parakeet-tdt-0.6b-v3-onnx',
    engine: 'onnx-asr',
    runtimeId: 'nemo-parakeet-tdt-0.6b-v3',
    localFolder: 'nemo-parakeet-tdt-0.6b-v3',
    requiredFiles: [
      'config.json',
      'encoder-model.int8.onnx',
      'decoder_joint-model.int8.onnx',
      'vocab.txt'
    ],
    label: 'Parakeet v3',
    badge: 'Мультиязычная · ONNX',
    sizeMb: 670,
    description: '25 европейских языков, и сама слышит, на каком вы говорите',
    latencyLabel: 'Меньше 1 с',
    languagesLabel: '25',
    accuracyLabel: 'Быстрая EU + RU',
    supportsDictionary: false,
    tier: 'primary'
  },
  {
    id: 'faster-whisper-small',
    repoId: 'Systran/faster-whisper-small',
    engine: 'faster-whisper',
    runtimeId: 'Systran/faster-whisper-small',
    label: 'Whisper Small',
    badge: 'Лёгкая · CPU',
    sizeMb: 480,
    description: 'Хорошее качество русского и английского без мощной видеокарты',
    latencyLabel: '~1–2 с',
    languagesLabel: '42',
    accuracyLabel: 'Базовая',
    supportsDictionary: true,
    tier: 'more'
  },
  {
    id: 'faster-whisper-medium',
    repoId: 'Systran/faster-whisper-medium',
    engine: 'faster-whisper',
    runtimeId: 'Systran/faster-whisper-medium',
    label: 'Whisper Medium',
    badge: 'Баланс · RU + EN',
    sizeMb: 1500,
    description: 'Классическая точная мультиязычная модель с хорошей пунктуацией',
    latencyLabel: '1.5–3 с',
    languagesLabel: '42',
    accuracyLabel: 'Высокая',
    supportsDictionary: true,
    tier: 'more'
  },
  {
    id: 'faster-whisper-base',
    repoId: 'Systran/faster-whisper-base',
    engine: 'faster-whisper',
    runtimeId: 'Systran/faster-whisper-base',
    label: 'Whisper Base',
    badge: 'Минимальная',
    sizeMb: 145,
    description: 'Ультра-лёгкая модель для слабого железа и быстрых тестов',
    latencyLabel: 'Меньше 1 с',
    languagesLabel: '42',
    accuracyLabel: 'Базовая',
    supportsDictionary: true,
    tier: 'more'
  }
]
