/*

Buffers are stored in the global state.

The model for a buffer is an Immutable Record of this shape:

  {document, selection, firstVisibleRow}

where

  - document is an Immutable List of the document's lines
  - selection is a JS object of shape {start:{row,column},end:{row,column}}
  - firstVisibleRow is the number of the first row visible in the editor's view

The 'init' action is sent when the editor view is created/destroyed.
  A reducer saves a reference to the view in the global state.
  A saga updates the editor view with the current model.
  A single view is supported.

The 'reset' action is sent when the model changes.
  A saga updates the editor view (if present) with the new model.

The 'edit', 'select' and 'scroll' actions are sent by the editor view when
user interaction change the view.
  Reducers update the model accordingly.

*/

import {call, put, race, take, takeEvery, takeLatest} from 'typed-redux-saga';
import {
    compressRange,
    createEmptyBufferState,
    documentToString,
    expandRange,
    isEmptyDocument,
    TextBufferHandler,
    uncompressIntoDocument
} from "./document";

import {AppStore} from "../store";
import {ReplayContext} from "../player/sagas";
import {PlayerInstant} from "../player";
import {Bundle} from "../linker";
import log from 'loglevel';
import {ActionTypes as StepperActionTypes, stepperDisplayError} from '../stepper/actionTypes';
import {platformAnswerLoaded, platformTaskRefresh} from '../task/platform/actionTypes';
import {appSelect} from '../hooks';
import {hasBlockPlatform, platformsList} from '../stepper/platforms';
import {CodecastPlatform} from '../stepper/codecast_platform';
import {App} from '../app_types';
import './ace_loader';
import './ace_modes';
import {
    BufferState,
    BufferStateParameters,
    BufferType,
    Document,
    Range,
    TextDocumentDelta,
    TextDocumentDeltaAction,
} from './buffer_types';
import {
    bufferChangeActiveBufferName,
    bufferDissociateFromSubmission,
    bufferEdit,
    bufferEditPlain,
    bufferInit,
    bufferModelEdit,
    bufferRemove,
    bufferReset,
    bufferResetDocument,
    bufferScrollToLine,
    bufferSelect
} from './buffers_slice';
import {
    bufferChangePlatform,
    bufferCreateSourceBuffer,
    bufferDownload,
    bufferDuplicateSourceBuffer,
    bufferReload,
    bufferResetToDefaultSourceCode,
} from './buffer_actions';
import {selectActiveBufferPlatform, selectSourceBuffers} from './buffer_selectors';
import {getDefaultSourceCode} from '../task/utils';
import {submissionChangeCurrentSubmissionId} from '../submission/submission_slice';
import {createQuickalgoLibrary} from '../task/libs/quickalgo_library_factory';
import {quickAlgoLibraries} from '../task/libs/quick_algo_libraries_model';
import {importPlatformModules, isBlocklyOrScratchImported} from '../task/libs/import_modules';
import {TaskAnswer} from '../task/task_types';
import {selectAnswer} from '../task/selectors';
import {RECORDING_FORMAT_VERSION} from '../version';
import {StepperStatus} from '../stepper';
import {canReloadAnswer} from '../task/platform/platform';
import {saveEditors} from '../submission/task_platform';
import {bufferGitSyncSagas} from './buffer_git_sync';
import {compressDocument, uncompressDocument} from './compression';
import {isServerSubmission} from '../submission/submission_selectors';
import {getMessage} from '../lang/messages';
import {ActionTypes as CommonActionTypes} from '../common/actionTypes';
import {showPopupMessageSaga} from '../common/prompt_modal';
import {ModalType} from '../common/modal_slice';
import {loadBlocklyHelperSaga} from '../stepper/js';

export default function(bundle: Bundle) {
    bundle.addSaga(buffersSaga);
    bundle.addSaga(bufferGitSyncSagas);

    bundle.defer(addRecordHooks);
    bundle.defer(addReplayHooks);
};

function* getNewBufferName() {
    const currentSourceBuffers = yield* appSelect(selectSourceBuffers);
    let i = 0;
    while (`source:${i}` in currentSourceBuffers) {
        i++;
    }

    return `source:${i}`;
}

function getNewFileName(state: AppStore, platform: CodecastPlatform) {
    const currentSourceBuffers = selectSourceBuffers(state);
    let j = 1;
    while (Object.values(currentSourceBuffers).find(buffer => platform === buffer.platform && getMessage('BUFFER_TAB_FILENAME').format({i: j}) === buffer.fileName)) {
        j++;
    }

    return getMessage('BUFFER_TAB_FILENAME').format({i: j});
}

export function isSubmissionBuffer(buffer: BufferState) {
    return null !== buffer.submissionIndex && undefined !== buffer.submissionIndex;
}

// A buffer is considered empty as long as the user has not written anything into it: it either has
// no content at all, or it still contains the default source code it was created with
function* isBufferEmpty(buffer: BufferState) {
    if (isEmptyDocument(buffer.document)) {
        return true;
    }

    const defaultSourceCode = yield* call(getDefaultSourceCode, buffer.platform);

    return documentToString(defaultSourceCode) === documentToString(buffer.document);
}

export interface BufferChangePlatformParameters {
    bufferName: string,
    platform: CodecastPlatform,
    document?: Document,
    // Ask the user to confirm the change when it makes the code of the buffer be erased
    askConfirmation?: boolean,
}

export function* changeBufferPlatform({bufferName, platform, document, askConfirmation}: BufferChangePlatformParameters) {
    const previousPlatform = yield* appSelect(state => state.buffers.buffers[bufferName].platform);
    if (document) {
        // A given document is put in the buffer at once, and stays there even if the import below fails:
        // otherwise the previous code could be saved in place of this document
        yield* put(bufferInit({buffer: bufferName, platform}));
        yield* put(bufferResetDocument({buffer: bufferName, document}));
    }

    // Without document, nothing is changed before the import, so that the buffer stays as it is if it fails
    const imported = yield* call(importBlockPlatformIfNecessary, platform);

    let state = yield* appSelect();
    const bufferState = state.buffers.buffers[bufferName];
    // The tab may have been closed during the import
    if (!bufferState || (!imported && !document)) {
        return;
    }

    const currentPlatform = document ? previousPlatform : bufferState.platform;
    // The code of a text platform cannot be converted into blocks, and the other way around,
    // so it has to be erased when the buffer changes from one kind of platform to the other
    const codeErased = hasBlockPlatform(currentPlatform) !== hasBlockPlatform(platform);

    if (askConfirmation && codeErased && !isEmptyDocument(bufferState.document)) {
        const confirmed = yield* call(showPopupMessageSaga, {
            message: getMessage('BUFFER_TAB_CHANGE_PLATFORM_ERASE_CODE').format({platform: platformsList[platform].name}),
            mode: ModalType.message,
            noButtonText: getMessage('CANCEL').s,
        });

        if (!confirmed) {
            return;
        }
    }

    yield* put(bufferInit({buffer: bufferName, platform}));

    const activeBufferName = yield* appSelect(state => state.buffers.activeBufferName);
    if (imported && codeErased && bufferName === activeBufferName) {
        // Recreate the library for the new platform, it loads the Blockly helper that a block
        // platform needs and it gives the context on which the default source code depends
        yield* call(createQuickalgoLibrary);
    }

    if (document || codeErased) {
        document = document ?? (yield* call(getDefaultSourceCode, platform));
        yield* put(bufferResetDocument({buffer: bufferName, document}));
    }

    state = yield* appSelect();
    const activeBufferPlatform = selectActiveBufferPlatform(state);
    if (state.options.platform !== activeBufferPlatform) {
        yield* put({type: CommonActionTypes.PlatformChanged, payload: {platform: activeBufferPlatform}});
    }
}

// Blockly is not loaded when the page has started with a text platform. Returns false if it can't be loaded.
// When it's already loaded, this must not wait at all: the callers rely on running synchronously
export function* importBlockPlatformIfNecessary(platform: CodecastPlatform): Generator<any, boolean> {
    const preload = yield* appSelect(state => state.options.preload);
    if (!hasBlockPlatform(platform) || preload || isBlocklyOrScratchImported()) {
        return true;
    }

    try {
        yield* call(importPlatformModules, platform, window.modulesPath);
    } catch (e) {
        console.error(e);
        yield* put(stepperDisplayError(getMessage('PLATFORM_RELOAD').format({platform: platformsList[platform].name})));

        return false;
    }

    return true;
}

// The user works with one tab per language (or several when tabs are enabled), so when the language
// of the platform changes we display the tab of this language: an existing one if there is already
// one, otherwise the current tab if it is still empty, otherwise a new tab
function* changePlatformSaga(platform: CodecastPlatform) {
    // Import the platform before changing anything, so that the current tab and its library keep
    // working in the meantime, and stay in place if the import fails
    const initialState: AppStore = yield* appSelect();
    const tabOfPlatform = platform === selectActiveBufferPlatform(initialState) ? initialState.buffers.activeBufferName : null;
    const {imported, tabClosed} = yield* race({
        imported: call(importBlockPlatformIfNecessary, platform),
        tabClosed: take(action => bufferRemove.match(action) && tabOfPlatform === action.payload),
    });

    const state: AppStore = yield* appSelect();
    if (platform !== state.options.platform) {
        // The user has chosen another platform during the import
        return;
    }

    if (tabClosed) {
        // The platform was only changed by displaying this tab: use the one of the tab displayed instead
        yield* put({type: CommonActionTypes.PlatformChanged, payload: {platform: selectActiveBufferPlatform(state)}});
        return;
    }

    if (!imported) {
        const activeBufferPlatform = selectActiveBufferPlatform(state);
        if (platform !== activeBufferPlatform) {
            yield* put({type: CommonActionTypes.PlatformChanged, payload: {platform: activeBufferPlatform, reloadTask: false}});
        }
        return;
    }

    const activeBufferName = state.buffers.activeBufferName;
    if (null === activeBufferName) {
        return;
    }

    const activeBuffer = state.buffers.buffers[activeBufferName];
    // The buffer whose content has to be replaced by the default source code of the new platform
    let bufferToFill: string = null;

    if (platform !== activeBuffer.platform || isSubmissionBuffer(activeBuffer)) {
        const sourceBuffers = selectSourceBuffers(state);
        const existingBufferName = Object.keys(sourceBuffers)
            .find(bufferName => platform === sourceBuffers[bufferName].platform && !isSubmissionBuffer(sourceBuffers[bufferName]));

        if (undefined !== existingBufferName) {
            yield* put(bufferChangeActiveBufferName(existingBufferName));
        } else if (!isSubmissionBuffer(activeBuffer) && (yield* call(isBufferEmpty, activeBuffer))) {
            yield* put(bufferInit({buffer: activeBufferName, platform}));
            bufferToFill = activeBufferName;
        } else {
            // The new tab is created empty, its content is only put in it once the library has been
            // recreated for its platform
            bufferToFill = yield* call(createSourceBufferFromDocument, TextBufferHandler.getEmptyDocument(), platform);
        }
    }

    // The library must be recreated for the new platform, in particular to load the Blockly helper
    // that a block platform needs
    if (hasBlockPlatform(window.currentPlatform) !== hasBlockPlatform(platform)) {
        yield* call(createQuickalgoLibrary);
    }

    if (null !== bufferToFill) {
        // The default source code is computed after the library creation because it depends on the
        // context of the new platform
        const document = yield* call(getDefaultSourceCode, platform);
        yield* put(bufferResetDocument({buffer: bufferToFill, document, goToEnd: true}));
    }
}

export function normalizeBufferToTaskAnswer(buffer: BufferState): TaskAnswer {
    let compressionEnabled = (CodecastPlatform.Output === buffer.platform);

    return {
        version: RECORDING_FORMAT_VERSION,
        document: compressionEnabled ? compressDocument(buffer.document) : buffer.document,
        fileName: buffer.fileName,
        platform: buffer.platform,
        compressed: compressionEnabled,
        ...(buffer.gitSync ? {gitSync: buffer.gitSync} : {}),
    };
}

export function* denormalizeBufferFromAnswer(answer: TaskAnswer): Generator<any, BufferStateParameters> {
    const state: AppStore = yield* appSelect();

    const platform = answer.platform ?? state.options.platform;
    const newFileName = answer.fileName ?? getNewFileName(state, answer.platform);
    let document = answer.document;
    if (answer.compressed) {
        document = uncompressDocument(document);
    }

    return {
        type: answer.document.type,
        source: true,
        document,
        fileName: newFileName,
        platform,
        ...(answer.gitSync ? {gitSync: answer.gitSync} : {}),
    }
}

interface BufferCreationParameters {
    noSwitch?: boolean, // Disable the automatic switch to the newly created buffer
}

export function* createSourceBufferFromDocument(document: Document, platform?: CodecastPlatform, bufferParameters: Partial<BufferStateParameters> = {}, creationParameters: BufferCreationParameters = {}) {
    const state: AppStore = yield* appSelect();

    platform = platform ?? state.options.platform;
    const newFileName = getNewFileName(state, platform);

    const newBuffer: BufferStateParameters = {
        type: document.type,
        source: true,
        fileName: newFileName,
        platform,
        document,
        ...bufferParameters,
    };

    return yield* call(createSourceBufferFromBufferParameters, newBuffer, creationParameters);
}

export function* createSourceBufferFromBufferParameters(parameters: BufferStateParameters, creationParameters: BufferCreationParameters = {}) {
    const newBufferName = yield* call(getNewBufferName);
    yield* put(bufferInit({buffer: newBufferName, ...parameters}));
    yield* put(bufferResetDocument({buffer: newBufferName, document: parameters.document, goToEnd: true}));

    if (!creationParameters.noSwitch) {
        yield* put(bufferChangeActiveBufferName(newBufferName));
    }

    return newBufferName;
}

function* createBufferFromSubmission(submissionId: number) {
    const newBufferName = yield* call(getNewBufferName);

    const state: AppStore = yield* appSelect();

    const submission = state.submission.taskSubmissions[submissionId];
    if (!isServerSubmission(submission) || !submission?.result?.sourceCode?.source) {
        return;
    }

    const platform = submission.result.sourceCode.params.sLangProg as CodecastPlatform;
    const document = TextBufferHandler.documentFromString(submission?.result?.sourceCode?.source);

    const answer: TaskAnswer = {
        document,
        platform,
        fileName: submission?.result?.sourceCode?.name,
    };

    const newBuffer = yield* call(denormalizeBufferFromAnswer, answer);
    newBuffer.submissionIndex = submissionId;

    yield* put(bufferInit({buffer: newBufferName, ...newBuffer}));
    yield* put(bufferResetDocument({buffer: newBufferName, document}));
    yield* put(bufferChangeActiveBufferName(newBufferName));
}

function* syncBlocklyHelperForActiveBuffer() {
    const platform = yield* appSelect(selectActiveBufferPlatform);
    if (!hasBlockPlatform(platform) || !(yield* call(importBlockPlatformIfNecessary, platform))) {
        return;
    }

    // The active buffer and the context may have changed during the import
    const state: AppStore = yield* appSelect();
    if (!hasBlockPlatform(selectActiveBufferPlatform(state))) {
        return;
    }

    const context = quickAlgoLibraries.getContext(null, state.environment);
    if (!context?.blocklyHelper || context.blocklyHelper.fake || typeof context.blocklyHelper.load !== 'function') {
        yield* call(loadBlocklyHelperSaga, context);
    }
}

function* buffersSaga() {
    yield* takeEvery(bufferDownload, function* () {
        const state: AppStore = yield* appSelect();
        const currentAnswer = selectAnswer(state);
        const answerString = documentToString(currentAnswer.document);

        const data = new Blob([answerString], {type: 'text/plain'});
        const textFile = window.URL.createObjectURL(data);

        const anchor = document.createElement('a');
        anchor.href = textFile
        anchor.target = '_blank';
        anchor.download = `program_${currentAnswer.platform}.txt`;
        anchor.click();
    });

    yield* takeEvery(bufferCreateSourceBuffer, function* ({payload: {document, platform, parameters}}) {
        const state: AppStore = yield* appSelect();
        const newPlatform = platform ?? state.options.platform;
        let newDocument: Document = document ?? (yield* call(getDefaultSourceCode, newPlatform));
        log.getLogger('editor').debug('Load new source code', newDocument);
        yield* call(createSourceBufferFromDocument, newDocument, newPlatform, parameters ?? {});
    });

    yield* takeEvery(bufferResetToDefaultSourceCode, function* ({payload: {bufferName}}) {
        const state: AppStore = yield* appSelect();
        const platform = state.buffers.buffers[bufferName].platform;
        const document = yield* call(getDefaultSourceCode, platform);

        yield* put(bufferResetDocument({buffer: bufferName, document}));
    });

    yield* takeEvery(bufferDuplicateSourceBuffer, function* () {
        const state: AppStore = yield* appSelect();
        const activeBuffer = state.buffers.activeBufferName;
        if (null === activeBuffer) {
            return;
        }
        const document = state.buffers.buffers[activeBuffer].document;
        const documentCopy = JSON.parse(JSON.stringify(document));
        yield* call(createSourceBufferFromDocument, documentCopy, state.buffers.buffers[activeBuffer].platform);
    });

    yield* takeEvery(bufferChangeActiveBufferName, function* () {
        const state: AppStore = yield* appSelect();
        const activeBuffer = state.buffers.activeBufferName;
        if (null === activeBuffer) {
            return;
        }

        if (state.stepper && state.stepper.status !== StepperStatus.Clear) {
            yield* put({type: StepperActionTypes.StepperExit});
        }

        const submissionIndex = state.buffers.buffers[activeBuffer].submissionIndex;
        const currentSubmissionIndex = state.submission.currentSubmissionId;

        if (currentSubmissionIndex !== submissionIndex) {
            yield* put(submissionChangeCurrentSubmissionId({submissionId: submissionIndex}));
        }

        const activeBufferPlatform = selectActiveBufferPlatform(state);
        if (state.options.platform !== activeBufferPlatform) {
            yield* put({type: CommonActionTypes.PlatformChanged, payload: {platform: activeBufferPlatform}});
        }
    });

    // takeLatest avoids overlapping loadBlocklyHelperSaga on rapid tab switch/close
    yield* takeLatest([bufferChangeActiveBufferName, bufferRemove], syncBlocklyHelperForActiveBuffer);

    yield* takeEvery(bufferReload, function* () {
        const state: AppStore = yield* appSelect();

        try {
            const fileContent = yield* call(pickFileAndGetContent);
            const document = uncompressIntoDocument(fileContent);

            if (BufferType.Block === document.type && !hasBlockPlatform(state.options.platform)) {
                throw new Error(getMessage('EDITOR_RELOAD_IMPOSSIBLE'));
            } else if (BufferType.Text === document.type && hasBlockPlatform(state.options.platform)) {
                throw new Error(getMessage('EDITOR_RELOAD_IMPOSSIBLE'));
            }

            const answer: TaskAnswer = {
                version: RECORDING_FORMAT_VERSION,
                document,
                platform: state.options.platform,
            };

            if (!(yield* call(canReloadAnswer, answer))) {
                throw new Error(getMessage('EDITOR_RELOAD_IMPOSSIBLE'));
            }

            // Save the work in progress before it gets replaced by the file content: it may not
            // have been saved yet because of the throttling
            yield* call(saveEditors);

            yield* put(platformAnswerLoaded(answer));
            yield* put(platformTaskRefresh());
        } catch (e: any) {
            if (e && e.message) {
                yield* put(stepperDisplayError(e.message));
            }
        }
    });

    yield* takeEvery(bufferDissociateFromSubmission, function* ({payload: {buffer}}) {
        const state = yield* appSelect();
        const bufferState = state.buffers.buffers[buffer];
        if (null !== bufferState.fileName) {
            return;
        }

        const newFileName = getNewFileName(state, bufferState.platform);
        yield* put(bufferInit({buffer, fileName: newFileName}));
    });

    yield* takeEvery(bufferChangePlatform, function* ({payload}) {
        yield* call(changeBufferPlatform, payload);
    });

    // @ts-ignore
    yield* takeEvery(CommonActionTypes.PlatformChanged, function* ({payload: {reloadTask}}) {
        if (false === reloadTask) {
            return;
        }

        const platform = yield* appSelect(state => state.options.platform);
        yield* call(changePlatformSaga, platform);
    });

    yield* takeEvery(submissionChangeCurrentSubmissionId, function* () {
        const state = yield* appSelect();
        const newSubmissionId = state.submission.currentSubmissionId;
        if (null === newSubmissionId) {
            return;
        }

        // Open (or re-open) a buffer for this submission
        for (let [bufferName, bufferState] of Object.entries(state.buffers.buffers)) {
            if (newSubmissionId === bufferState.submissionIndex) {
                if (state.buffers.activeBufferName !== bufferName) {
                    yield* put(bufferChangeActiveBufferName(bufferName));
                }

                return;
            }
        }

        yield* call(createBufferFromSubmission, newSubmissionId);
    });
}

function pickFileAndGetContent(): Promise<string> {
    return new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        let fileSelected = false;

        input.onchange = e => {
            const files = (e.target as HTMLInputElement).files;
            if (!files.length) {
                reject();
            }
            fileSelected = true;

            const file = files[0];
            const textType = /text.*/;
            if (!file.type.match(textType)) {
                reject(new Error(getMessage('EDITOR_RELOAD_IMPOSSIBLE')));
                return;
            }

            const reader = new FileReader();
            reader.readAsText(files[0],'UTF-8');

            reader.onload = readerEvent => {
                const content = String(readerEvent.target.result);
                resolve(content);
            }
        }

        // Add fail-safe to avoid memory leaks if the window has regained focus for more than 10 secs
        document.body.onfocus = () => {
            document.body.onfocus = null;
            setTimeout(() => {
                if (!fileSelected) {
                    log.getLogger('editor').debug('No file selected');
                    reject();
                }
            }, 10000);
        };

        input.click();
    });
}

function addRecordHooks({recordApi}: App) {
    recordApi.onStart(function* (init) {
        const state: AppStore = yield* appSelect();

        init.buffers = {};
        for (let bufferName of Object.keys(state.buffers.buffers)) {
            const bufferModel = state.buffers.buffers[bufferName];

            init.buffers[bufferName] = {
                document: documentToString(bufferModel.document),
                selection: compressRange(bufferModel.selection),
                firstVisibleRow: bufferModel.firstVisibleRow
            }
        }
    });
    recordApi.on(bufferSelect.type, function* (addEvent, action) {
        const {buffer, selection} = action.payload;

        yield* call(addEvent, 'buffer.select', buffer, compressRange(selection));
    });
    recordApi.on(bufferEdit.type, function* (addEvent, action) {
        const state: AppStore = yield* appSelect();
        const {buffer, delta} = action.payload;
        const {start, end} = delta;
        const range: Range = {start, end};

        const {platform} = state.options;
        if (buffer === 'output' && platform === CodecastPlatform.Python) {
            // For python, the full output is retrieved from the interpreter at each step.

            return;
        }

        if (delta.action === 'insert') {
            yield* call(addEvent, 'buffer.insert', buffer, compressRange(range), delta.lines);
        } else {
            yield* call(addEvent, 'buffer.delete', buffer, compressRange(range));
        }
    });
    recordApi.on(bufferEditPlain.type, function* (addEvent, action) {
        const {buffer, document} = action.payload;
        let content = documentToString(document);
        yield* call(addEvent, 'buffer.edit_plain', buffer, content);
    });
    recordApi.on(bufferScrollToLine.type, function* (addEvent, action) {
        const {buffer, firstVisibleRow} = action.payload;

        yield* call(addEvent, 'buffer.scroll', buffer, firstVisibleRow);
    });
}

// For retro-compatibility: in Codecast 7.4, the default buffer is now source:0 and not source anymore
function* fixBufferName(bufferName: string) {
    if ('source' === bufferName) {
        const currentSourceBuffers = yield* appSelect(selectSourceBuffers);

        return Object.keys(currentSourceBuffers)[0];
    } else {
        return bufferName;
    }
}

function addReplayHooks({replayApi}: App) {
    log.getLogger('editor').debug('Add replay hooks for editor');
    replayApi.on('start', function* (replayContext: ReplayContext, event) {
        const {buffers} = event[2];
        for (let bufferName of Object.keys(buffers)) {
            const content = buffers[bufferName].document;
            const document = uncompressIntoDocument(content);
            const bufferState = {
                ...createEmptyBufferState(document.type),
                ...(buffers[bufferName].selection ? {selection: expandRange(buffers[bufferName].selection)} : {}),
                firstVisibleRow: buffers[bufferName].firstVisibleRow,
                document,
            };

            bufferName = yield* call(fixBufferName, bufferName);
            log.getLogger('editor').debug('[buffer] replay api start', bufferState);
            yield* put(bufferReset({buffer: bufferName, state: bufferState}));
        }
    });
    replayApi.on('buffer.select', function* (replayContext: ReplayContext, event) {
        const buffer = yield* call(fixBufferName, event[2]);
        const selection = expandRange(event[3]);
        yield* put(bufferSelect({buffer, selection}));
    });
    replayApi.on('buffer.edit_plain', function* (replayContext: ReplayContext, event) {
        const buffer = yield* call(fixBufferName, event[2]);
        const content = event[3];
        const document = uncompressIntoDocument(content);
        yield* put(bufferEditPlain({buffer, document}))
    });
    replayApi.on(['buffer.insert', 'buffer.delete'], function*(replayContext: ReplayContext, event) {
        // XXX use reducer imported from common/buffers
        const buffer = yield* call(fixBufferName, event[2]);
        const range = expandRange(event[3]);
        let delta: TextDocumentDelta;
        if (event[1].endsWith('insert')) {
            delta = {
                action: TextDocumentDeltaAction.Insert,
                start: range.start,
                end: range.end,
                lines: event[4]
            };
        } else if (event[1].endsWith('delete')) {
            delta = {
                action: TextDocumentDeltaAction.Remove,
                start: range.start,
                end: range.end,
            };
        }

        if (delta) {
            yield* put(bufferEdit({buffer, delta}));
            replayContext.addSaga(function* () {
                yield* put(bufferModelEdit({buffer, delta}));
            });
        }
    });
    replayApi.on('buffer.scroll', function* (replayContext: ReplayContext, event) {
        // XXX use reducer imported from common/buffers
        const buffer = yield* call(fixBufferName, event[2]);
        const firstVisibleRow = event[3];

        yield* put(bufferScrollToLine({buffer, firstVisibleRow}));
    });
    replayApi.onReset(function* ({state}: PlayerInstant, quick) {
        /* Reset all buffers. */
        log.getLogger('editor').debug('Editor Buffer Reset', state);
        for (let buffer of Object.keys(state.buffers.buffers)) {
            const model = state.buffers.buffers[buffer];
            yield* put(bufferReset({buffer, state: model}))
        }
    });
}
