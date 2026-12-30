type AudioModelSelection = {
    provider: 'gemini' | 'openai' | 'parakeet';
    model: string;
    postprocessAi?: string;
    postprocessModel?: string;
};

type AudioExecutionOptions = AudioModelSelection;

const DEFAULT_AUDIO_MODEL_SELECTION = 'gemini:auto';
const DEFAULT_AUDIO_CHAT_MODEL_SELECTION = 'auto:auto';
const DEFAULT_OCR_MODEL_SELECTION = 'gemini:auto';
const LEGACY_AUDIO_MODEL_SELECTIONS: Record<string, string> = {
    'gemini:gemini-3.5-flash': 'gemini:auto',
    'openai:gpt-4o-transcribe-diarize': 'openai:auto',
};

// 外したローカルの音声認識（ReazonSpeech K2・VibeVoice-ASR）を選んでいた設定は、Parakeet に替える。
// 既定の Gemini に戻すと、手元で済ませるつもりの音声を外へ送ってしまうので、ローカルのまま・後処理 off にする。
const REMOVED_LOCAL_AUDIO_PROVIDERS = new Set(['reazon-k2', 'vibevoice-asr']);

// 保存した GUI の状態の版。2 から「Parakeet では Chat API の全体補正が既定で Off」。
// 0.3.0 は Parakeet を選んでもチェックが On のまま保存されたので、この版より前の保存値は Parakeet なら Off に戻す。
const AUDIO_GUI_STATE_VERSION = 2;

function normalizePostprocessAi(value: any, fallback: string) {
    const text = String(value || '').trim().toLowerCase();
    return ['auto', 'gemini', 'openai', 'off'].includes(text) ? text : fallback;
}

function splitProviderModelSelection(value: any) {
    const raw = String(value || '').trim();
    const separatorIndex = raw.indexOf(':');
    if (separatorIndex < 0) return [raw, ''];
    return [raw.slice(0, separatorIndex), raw.slice(separatorIndex + 1)];
}

function normalizeAudioChatModelSelection(value: any) {
    const [rawProvider, rawModel] = splitProviderModelSelection(value);
    const provider = String(rawProvider || '').trim().toLowerCase();
    const model = String(rawModel || '').trim() || 'auto';
    if (provider === 'gemini' || provider === 'openai') {
        return `${provider}:${model}`;
    }
    return DEFAULT_AUDIO_CHAT_MODEL_SELECTION;
}

function normalizeOcrModelSelection(value: any) {
    const [rawProvider, rawModel] = splitProviderModelSelection(value);
    const provider = String(rawProvider || '').trim().toLowerCase();
    const model = String(rawModel || '').trim() || 'auto';
    if (provider === 'gemini' || provider === 'claude' || provider === 'openai') {
        return `${provider}:${model}`;
    }
    return DEFAULT_OCR_MODEL_SELECTION;
}

function parseOcrModelSelection(value: any) {
    const [provider, model] = splitProviderModelSelection(normalizeOcrModelSelection(value));
    return {
        provider,
        model: String(model || 'auto').trim() || 'auto',
    };
}

function parseAudioChatModelSelection(value: any) {
    const [provider, model] = splitProviderModelSelection(normalizeAudioChatModelSelection(value));
    if (provider === 'gemini' || provider === 'openai') {
        return {
            postprocessAi: provider,
            ...(model && model !== 'auto' ? { postprocessModel: model } : {}),
        };
    }
    return { postprocessAi: 'auto' };
}

function normalizeAudioModelSelection(value: any) {
    const raw = String(value || '').trim();
    const migrated = LEGACY_AUDIO_MODEL_SELECTIONS[raw] || raw;
    const [provider, model, postprocessAi] = migrated.split(':');

    if (provider === 'gemini' || provider === 'openai') {
        return `${provider}:${String(model || 'auto').trim() || 'auto'}`;
    }
    if (provider === 'parakeet') {
        return `parakeet:auto:${normalizePostprocessAi(postprocessAi, 'off')}`;
    }
    if (REMOVED_LOCAL_AUDIO_PROVIDERS.has(provider)) {
        return 'parakeet:auto:off';
    }
    return DEFAULT_AUDIO_MODEL_SELECTION;
}

function isLocalAudioModelSelection(value: any) {
    return normalizeAudioModelSelection(value).split(':')[0] === 'parakeet';
}

// 保存してあった「Chat APIで全体補正」のチェックを読む。
// 手元で済ませるつもりの本文を外へ送らないよう、次のときは Off にする:
// 外したローカルの音声認識から Parakeet へ移したとき、Parakeet で保存値が無いとき、Parakeet で前の版の保存値のとき。
function resolveSavedAudioPostprocess(value: any) {
    const savedProvider = String(value?.currentAudioModel || '').trim().split(':')[0];
    if (REMOVED_LOCAL_AUDIO_PROVIDERS.has(savedProvider)) return false;
    if (isLocalAudioModelSelection(value?.currentAudioModel)) {
        const savedByCurrentVersion = Number(value?.audioGuiStateVersion) >= AUDIO_GUI_STATE_VERSION;
        return savedByCurrentVersion && value?.currentAudioPostprocess === true;
    }
    return value?.currentAudioPostprocess !== false;
}

// 音声モデルを替えたあとの「Chat APIで全体補正」のチェック。
// Parakeet に替えたら外す（使うときは入れ直せる）。それ以外は今のまま。
function audioPostprocessAfterModelChange(previousModel: any, nextModel: any, currentPostprocess: boolean) {
    if (isLocalAudioModelSelection(nextModel) && !isLocalAudioModelSelection(previousModel)) return false;
    return currentPostprocess === true;
}

// 画面の選択を、CLI へ渡す音声の設定にする。チェックが外れていれば後処理は off。
function buildAudioOptionsFromGuiState(state: any) {
    return {
        ...parseAudioModelSelection(state?.currentAudioModel),
        ...(state?.currentAudioPostprocess === true
            ? parseAudioChatModelSelection(state?.currentAudioChatModel)
            : { postprocessAi: 'off' }),
    };
}

function migrateAudioGuiState(value: any) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return {
        ...value,
        audioGuiStateVersion: AUDIO_GUI_STATE_VERSION,
        currentAudioModel: normalizeAudioModelSelection(value.currentAudioModel),
        currentAudioPostprocess: resolveSavedAudioPostprocess(value),
        currentAudioChatModel: normalizeAudioChatModelSelection(value.currentAudioChatModel),
        currentOcrModel: normalizeOcrModelSelection(
            value.currentOcrModel || `${String(value.currentAiProvider || 'gemini').trim()}:auto`,
        ),
    };
}

function parseAudioModelSelection(value: any): AudioModelSelection {
    const [provider, model, postprocessAi] = normalizeAudioModelSelection(value).split(':');
    if (provider === 'parakeet') {
        return {
            provider: 'parakeet',
            model: 'auto',
            postprocessAi: normalizePostprocessAi(postprocessAi, 'off'),
        };
    }
    return {
        provider: provider === 'gemini' ? 'gemini' : 'openai',
        model: String(model || 'auto').trim() || 'auto',
    };
}

function resolveAudioExecutionOptions(
    audioOptions: any,
    getProviderModel: (provider: string, modelType: string) => string,
): AudioExecutionOptions {
    const provider = String(audioOptions?.provider || 'gemini').trim().toLowerCase();
    const postprocessAi = String(audioOptions?.postprocessAi || '').trim();
    const supportsPostprocessSelection = provider === 'parakeet';
    const serializedSelection = [
        provider,
        String(audioOptions?.model || 'auto'),
        ...(supportsPostprocessSelection && postprocessAi ? [postprocessAi] : []),
    ].join(':');
    const selection = parseAudioModelSelection(serializedSelection);
    const resolvedPostprocessAi = normalizePostprocessAi(
        postprocessAi || selection.postprocessAi,
        selection.provider === 'parakeet' ? 'off' : 'auto',
    );
    const requestedPostprocessModel = String(audioOptions?.postprocessModel || '').trim();
    const resolvedPostprocessModel = (resolvedPostprocessAi === 'gemini' || resolvedPostprocessAi === 'openai')
        ? requestedPostprocessModel || getProviderModel(resolvedPostprocessAi, 'chat')
        : '';
    const requestedModel = String(selection.model || '').trim();
    const useConfiguredModel = !requestedModel || requestedModel.toLowerCase() === 'auto';

    if (selection.provider === 'gemini') {
        return {
            ...selection,
            postprocessAi: resolvedPostprocessAi,
            ...(resolvedPostprocessModel ? { postprocessModel: resolvedPostprocessModel } : {}),
            model: useConfiguredModel
                ? getProviderModel('gemini', 'transcription') || 'gemini-3.5-transcribe'
                : requestedModel,
        };
    }
    if (selection.provider === 'openai') {
        return {
            ...selection,
            postprocessAi: resolvedPostprocessAi,
            ...(resolvedPostprocessModel ? { postprocessModel: resolvedPostprocessModel } : {}),
            model: useConfiguredModel
                ? getProviderModel('openai', 'transcription') || 'gpt-4o-transcribe-diarize'
                : requestedModel,
        };
    }
    return {
        ...selection,
        postprocessAi: resolvedPostprocessAi,
        ...(resolvedPostprocessModel ? { postprocessModel: resolvedPostprocessModel } : {}),
    };
}

const audioModelStateApi = {
    AUDIO_GUI_STATE_VERSION,
    DEFAULT_AUDIO_MODEL_SELECTION,
    DEFAULT_AUDIO_CHAT_MODEL_SELECTION,
    DEFAULT_OCR_MODEL_SELECTION,
    normalizeAudioModelSelection,
    normalizeAudioChatModelSelection,
    normalizeOcrModelSelection,
    migrateAudioGuiState,
    audioPostprocessAfterModelChange,
    buildAudioOptionsFromGuiState,
    parseAudioModelSelection,
    parseAudioChatModelSelection,
    parseOcrModelSelection,
    resolveAudioExecutionOptions,
};

if (typeof window !== 'undefined') {
    (window as any).mimiAudioModelState = audioModelStateApi;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = audioModelStateApi;
}
