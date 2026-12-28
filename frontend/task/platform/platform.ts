import {call, fork, put, take, takeEvery} from 'typed-redux-saga';
import stringify from 'json-stable-stringify-without-jsonify';
import {getHeight, windowHeightMonitorSaga} from "./window_height_monitor";
import {Bundle} from "../../linker";
import makeTaskChannel from './task_channel';
import makePlatformAdapter, {makePlatformHelperChannel} from './platform_adapter';
import {
    platformAnswerGraded,
    platformAnswerLoaded,
    platformTaskLink,
    platformTaskRefresh,
    platformValidateEvent,
    taskGetAnswerEvent,
    taskGetHeightEvent,
    taskGetHistoryEvent,
    taskGetMetadataEvent,
    taskGetResourcesPost,
    taskGetStateEvent,
    taskGetViewsEvent,
    taskGradeAnswerEvent,
    taskLoadEvent,
    taskReloadAnswerEvent,
    taskReloadHistoryEvent,
    taskReloadStateEvent,
    taskShowViewsEvent,
    taskUnloadEvent,
    taskUpdateTokenEvent,
} from './actionTypes';
import {Action, ActionCreator} from "redux";
import {
    platformSaveAnswer,
    platformSaveScore,
    platformTaskRandomSeedUpdated,
    platformTokenUpdated,
    TaskLevel,
    TaskLevelName,
    taskLevelsList,
} from "./platform_slice";
import {Effect} from "@redux-saga/types";
import log from "loglevel";
import {importPlatformModules} from '../libs/import_modules';
import {taskLoaded} from '../task_slice';
import {appSelect} from '../../hooks';
import {ActionTypes as LayoutActionTypes} from '../layout/actionTypes';
import {SubmissionExecutionScope} from '../../submission/submission_slice';
import {LayoutView} from '../layout/layout_types';
import {taskLoad} from '../task_actions';
import {levelScoringData} from '../../submission/scoring';
import {Codecast} from '../../app_types';
import {BufferType, Document} from '../../buffers/buffer_types';
import {bufferFocus} from '../../buffers/buffers_slice';
import {selectActiveView} from '../layout/layout';
import {quickAlgoLibraries} from '../libs/quick_algo_libraries_model';
import {ActionTypes} from '../../common/actionTypes';
import {isServerTask, TaskAnswer} from '../task_types';
import {RECORDING_FORMAT_VERSION} from '../../version';
import {BlockBufferHandler, uncompressIntoDocument} from '../../buffers/document';
import {CodecastPlatform} from '../../stepper/codecast_platform';
import {hasBlockPlatform} from '../../stepper/platforms';
import {AppStore} from '../../store';
import {stepperDisplayError} from '../../stepper/actionTypes';
import {getTaskPlatformMode, recordingProgressSteps, TaskPlatformMode} from '../utils';
import {getAudioTimeStep} from '../task_selectors';
import {
    isEditorStateReloaded,
    loadEditorStateHistory,
    reloadEditorStateHistoryElement,
    saveEditors,
} from '../../submission/task_platform';
import {getTaskSolution} from '../instructions/instructions';
import {taskFillResources} from './resources';
import {getAvailablePlatforms} from '../libs/quickalgo_library_factory';
import {getMessage} from '../../lang/messages';
import {DeferredPromise} from '../../utils/app';

let getTaskAnswer: () => Generator<unknown, TaskAnswer>;
let getTaskState: () => Generator;
let getTaskLevel: () => Generator<unknown, TaskLevelName>;
let taskChangeLevel: ActionCreator<Action>;
let taskGrader: TaskGrader;

export let taskApi: any;
export let platformApi: ReturnType<typeof makePlatformAdapter> = null;

export function* getTaskAnswerAggregated() {
    const currentAnswer: TaskAnswer = yield getTaskAnswer();

    const levels = yield* appSelect(state => state.platform.levels);
    if (levels && Object.keys(levels).length) {
        const currentLevel = yield* appSelect(state => state.task.currentLevel);
        const answers = {};
        for (let {level, answer} of Object.values(levels)) {
            answers[level] = level === currentLevel ? currentAnswer : answer;
        }

        return answers;
    } else {
        return currentAnswer;
    }
}

export function selectTaskMetadata() {
    // Don't use state.task.currentTask here because it may not be defined yet;
    // task.getMetaData is called before task.load so before loading the task from the back-end
    const urlParameters = new URLSearchParams(window.location.search);
    const serverTask = urlParameters.has('taskId') || window.PEMTaskMetaData;

    const defaultMetadata = {
        fullFeedback: true,
        minWidth: "auto",
    };

    return {
        ...(window.json ?? window.PEMTaskMetaData ?? defaultMetadata),
        autoHeight: true,
        ...(!serverTask ? {disablePlatformProgress: true} : {}),
        usesTokens: true, // To receive task token
        ...(serverTask ? {savesHistory: true} : {}),
        apiVersion: 3,
        minApiVersion: 1,
    };
}

function sendErrorLog() {
    // Send errors to the platform
    let args = Array.prototype.slice.call(arguments);
    try {
        window.platform.log(["error", args]);
    } catch(e) {}
}

function* dispatchActionToStore(action: Action) {
    const environmentStore = Codecast.environments['main'].store;
    yield* call(environmentStore.dispatch, action);
}

function* linkTaskPlatformSaga() {
    const state = yield* appSelect();
    if ('main' !== state.environment || null !== platformApi) {
        return;
    }

    platformApi = makePlatformAdapter(window.platform);

    window.onerror = sendErrorLog;

    const taskChannel = yield* call(makeTaskChannel);
    taskApi = ((yield* take(taskChannel)) as {task: any}).task;

    yield* takeEvery(taskChannel, dispatchActionToStore);

    window.task = taskApi;
    if (window.implementGetResources) {
        window.implementGetResources(window.task);
    }
    yield* call(platformApi.initWithTask, taskApi);

    window.taskGetResourcesPostListeners ??= [];
    window.taskGetResourcesPostListeners.push((res, callback) => {
        Codecast.environments['main'].store.dispatch(taskGetResourcesPost(res, callback));
    });
}

export function* subscribePlatformHelper() {
    const platformHelperChannel = yield* call(makePlatformHelperChannel);
    const platformHelper = ((yield* take(platformHelperChannel)) as {platformHelper: any}).platformHelper;
    platformApi.subscribe(platformHelper);
    yield* takeEvery(platformHelperChannel, dispatchActionToStore);
}

export function isTaskPlatformLinked(): boolean {
    return null !== platformApi;
}

function* taskAnswerReloadedSaga () {
    const nextLevel = yield* call(taskGetNextLevelToIncreaseScore);
    const taskLevel = yield* appSelect(state => state.task.currentLevel);
    log.getLogger('platform').debug('Task answer reloaded, next version = ' + nextLevel);

    if (null !== nextLevel && nextLevel !== taskLevel) {
        yield* put(taskChangeLevel(nextLevel));
    }
}

export function* taskGetNextLevelToIncreaseScore(currentLevelMaxScore: TaskLevelName = null): Generator<any, TaskLevelName, any> {
    const taskLevels = yield* appSelect(state => state.platform.levels);
    let nextLevel: TaskLevelName = null;

    const levelScores = Object.values(taskLevels).map(element => ({
        level: element.level,
        score: currentLevelMaxScore === element.level ? 1 : element.score,
    }));
    const reconciledScore = computeReconciledScore(levelScores);

    const topLevel = getTopLevel(levelScores.map(elm => elm.level));
    for (let {level} of Object.values(taskLevels)) {
        let {scoreCoefficient} = levelScoringData[level];
        if (level === topLevel) {
            scoreCoefficient = 1;
        }
        const levelMaxScore = scoreCoefficient;
        if (levelMaxScore > reconciledScore) {
            nextLevel = level;
            break;
        }
    }

    return nextLevel;
}

export function selectShowDifferentViews(state: AppStore): boolean {
    const levelGridInfos = state.task.levelGridInfos;
    const {supportsTabs} = state.platform.taskParams;
    if (!supportsTabs || !levelGridInfos) {
        return false;
    }

    const context = quickAlgoLibraries.getContext(null, 'main');
    if (levelGridInfos && 'showViews' in levelGridInfos) {
        return levelGridInfos.showViews;
    }

    const levels = state.platform.levels;
    if (context?.showViews && 1 >= Object.keys(levels).length) {
        return context.showViews();
    }

    return false;
}

function* taskGetViewsEventSaga ({payload: {success}}: ReturnType<typeof taskGetViewsEvent>) {
    const views = yield* call(getSupportedViews);
    const showViews = yield* appSelect(selectShowDifferentViews);

    yield* call(success, views, showViews);
}

function* getSupportedViews() {
    const showViews = yield* appSelect(selectShowDifferentViews);
    const hasSolution = yield* appSelect(getTaskSolution);

    if (showViews) {
        return {
            [LayoutView.Task]: {},
            [LayoutView.Editor]: {},
            ...(hasSolution ? {[LayoutView.Solution]: {}} : {}),
        }
    } else {
        return {
            [LayoutView.Task]: {},
        };
    }
}

function* taskShowViewsEventSaga ({payload: {views, success}}: ReturnType<typeof taskShowViewsEvent>) {
    const supportedViews = yield* call(getSupportedViews);
    // Use views system only if we support at least 2 views, otherwise we display everything
    let selectedViews = Object.keys(supportedViews).length >= 2 ? views : {};
    const previousView = yield* appSelect(selectActiveView);
    yield* put({type: LayoutActionTypes.LayoutViewsChanged, payload: {views: selectedViews}});
    const newView = yield* appSelect(selectActiveView);

    // When the user switches from another view (e.g. instructions) to the solving view, focus the code editor
    if (null !== previousView && LayoutView.Editor !== previousView && LayoutView.Editor === newView) {
        const activeBufferName = yield* appSelect(state => state.buffers.activeBufferName);
        const activeBuffer = yield* appSelect(state => activeBufferName ? state.buffers.buffers[activeBufferName] : null);
        if (activeBuffer && BufferType.Text === activeBuffer.type) {
            yield* put(bufferFocus({buffer: activeBufferName}));
        }
    }
    yield* call(success);
}

function* taskUpdateTokenEventSaga ({payload: {token, success, error}}: ReturnType<typeof taskUpdateTokenEvent>) {
    const deferredPromise = new DeferredPromise<void>();
    yield* put(platformTokenUpdated({token, deferredPromise: deferredPromise}));

    try {
        yield deferredPromise.promise;
        yield* call(success);
    } catch (e) {
        yield* call(error, `Task token could not be updated: ${String(e)}`);
    }
}

function* taskGetHeightEventSaga ({payload: {success}}: ReturnType<typeof taskGetHeightEvent>) {
    yield* call(success, getHeight());
}

function* taskUnloadEventSaga ({payload: {success}}: ReturnType<typeof taskUnloadEvent>) {
    // Save the last changes made to the editor, they may not have been saved yet because of the throttling
    yield* call(saveEditors);

    yield* call(success);
}

function* taskGetMetaDataEventSaga ({payload: {success}}: ReturnType<typeof taskGetMetadataEvent>) {
    const metadata = yield* appSelect(selectTaskMetadata);

    yield* call(success, metadata);
}

function* taskGetAnswerEventSaga (action: ReturnType<typeof taskGetAnswerEvent>) {
    const state = yield* appSelect();
    const taskPlatformMode = getTaskPlatformMode(state);
    if (TaskPlatformMode.RecordingProgress === taskPlatformMode) {
        yield* call(action.payload.success, getAudioTimeStep(state));
    } else {
        const answer = yield getTaskAnswerAggregated();
        yield* call(action.payload.success, stringify(answer));
    }
}

function* backwardCompatibilityConvert(answer: any): Generator<any, TaskAnswer, any> {
    if (!answer) {
        return null;
    }

    // This should not happen but for backward-compatibility, do this
    // to avoid losing the answer in case the answer has levels
    // but the task does not recognize levels anymore
    for (let level of taskLevelsList) {
        if ('object' === typeof answer && level in answer) {
            answer = answer[level];
            break;
        }
    }

    if ('object' === typeof answer && answer.version) {
        return answer;
    }

    let platform = yield* appSelect(state => state.options.platform);

    // Try to set appropriate platform
    let document: Document;
    if (answer.blockly) {
        document = BlockBufferHandler.documentFromObject(answer);
        if (!hasBlockPlatform(platform)) {
            platform = CodecastPlatform.Blockly;
        }
    } else if ('string' === typeof answer) {
        document = uncompressIntoDocument(answer);
        if (hasBlockPlatform(platform)) {
            platform = CodecastPlatform.Python;
        }
    } else {
        throw new Error("Unknown answer format");
    }

    return {
        version: RECORDING_FORMAT_VERSION,
        document,
        platform,
    }
}

function* isAnswerAccepted(answer: TaskAnswer) {
    if (!answer) {
        return false;
    }

    const state = yield* appSelect();
    const canChangePlatform = state.options.canChangePlatform;
    const platform = state.options.platform;
    if (!canChangePlatform && answer.platform !== platform) {
        return false;
    }

    let availablePlatforms = yield* call(getAvailablePlatforms);
    if (-1 === availablePlatforms.indexOf(answer.platform) && availablePlatforms.length) {
        return false;
    }

    return true;
}

function* importAnswerPlatform(answer: TaskAnswer) {
    const preload = yield* appSelect(state => state.options.preload);
    if (!preload) {
        yield* call(importPlatformModules, answer.platform, window.modulesPath);
    }
}

export function* canReloadAnswer(answer: TaskAnswer) {
    if (!(yield* call(isAnswerAccepted, answer))) {
        return false;
    }

    yield* call(importAnswerPlatform, answer);

    return true;
}

// Returns the error if the platform of the answer can't be loaded. The answer must be reloaded all the same,
// otherwise the task would later send back to the platform another code, or nothing, in place of this answer
function* checkReloadedAnswer(answer: TaskAnswer, rawAnswer: string) {
    if (!(yield* call(isAnswerAccepted, answer))) {
        throw new Error("This answer is not accepted: " + rawAnswer)
    }

    try {
        yield* call(importAnswerPlatform, answer);
    } catch (e) {
        return e;
    }

    return null;
}

function* taskGetHistoryEventSaga ({payload: {options, success, error}}: ReturnType<typeof taskGetHistoryEvent>) {
    try {
        const historyElements = yield* call(loadEditorStateHistory, options);
        yield* call(success, historyElements);
    } catch (ex: any) {
        console.error(`The history of the editor could not be loaded: ${ex.message}`, ex);
        yield* call(error, `The history of the editor could not be loaded: ${ex.message}`);
    }
}

function* taskReloadHistoryEventSaga ({payload: {options, success, error}}: ReturnType<typeof taskReloadHistoryEvent>) {
    try {
        yield* call(reloadEditorStateHistoryElement, options.elementId);
        yield* call(success);
    } catch (ex: any) {
        console.error(`This version of the editor could not be reloaded (${options.elementId}): ${ex.message}`, ex);
        yield* put(stepperDisplayError(getMessage('EDITOR_RELOAD_IMPOSSIBLE').s));
        yield* call(error, `This version of the editor could not be reloaded: ${ex.message}`);
    }
}

function* taskReloadAnswerEventSaga ({payload: {answer, success, error, options}}: ReturnType<typeof taskReloadAnswerEvent>) {
    try {
        // The state of the editor saved on the task platform has already been restored, and it
        // holds all the code tabs and all the tests, when the answer of the platform only holds the
        // code of one tab: reloading it would overwrite the work that has just been restored. An
        // answer that comes with an idUserAnswer is a specific submission that the platform asks to
        // display, that one is always reloaded
        if (isEditorStateReloaded() && !options.idUserAnswer) {
            yield* call(success);

            return;
        }

        // With savesHistory, the platform no longer backs up the work in progress before reloading
        // another answer: save it now, it may not have been saved yet because of the throttling
        yield* call(saveEditors);

        let importError = null;
        const taskLevels = yield* appSelect(state => state.platform.levels);
        if (taskLevels && Object.keys(taskLevels).length && answer) {
            const currentLevel = yield getTaskLevel();
            const answerObject = JSON.parse(answer);
            if ('object' !== typeof answerObject) {
                throw new Error("Answer is not an object: " + answer);
            }
            const convertedAnswer = {};
            for (let {level} of Object.values(taskLevels)) {
                // The answer can represent the view percentage of the Codecast
                if (!answerObject[level] || 'number' === typeof answerObject[level]) {
                    continue;
                }
                convertedAnswer[level] = yield* call(backwardCompatibilityConvert, answerObject[level]);
                importError = (yield* call(checkReloadedAnswer, convertedAnswer[level], answer)) ?? importError;

                yield* put(platformSaveAnswer({level, answer: convertedAnswer[level]}));
                if (level === currentLevel) {
                    yield* put(platformAnswerLoaded(convertedAnswer[level]));
                    yield* put(platformTaskRefresh());
                }
            }

            if (importError) {
                throw importError;
            }

            const currentTask = yield* appSelect(state => state.task.currentTask);
            if (!isServerTask(currentTask)) {
                // Grade with updateScore = true and showResult = false

                const deferredPromise = new DeferredPromise();
                yield* call(taskGradeAnswerEventSaga, taskGradeAnswerEvent(JSON.stringify(convertedAnswer), null, deferredPromise.resolve, deferredPromise.reject, true, false));
                yield deferredPromise;
            }

            yield* call(taskAnswerReloadedSaga);
        } else if (answer) {
            const parsedAnswer = JSON.parse(answer);
            if ('number' !== typeof parsedAnswer) {
                const answerObject = yield* call(backwardCompatibilityConvert, parsedAnswer);
                importError = yield* call(checkReloadedAnswer, answerObject, answer);

                yield* put(platformAnswerLoaded(answerObject));
                yield* put(platformTaskRefresh());

                if (importError) {
                    throw importError;
                }
            }
        }

        if (options.idUserAnswer) {
            const {score, message} = yield* call([taskGrader, taskGrader.reloadServerSubmissionFromUserAnswerId], options.idUserAnswer);
            yield* put(platformAnswerGraded({score, message}));
        }

        yield* call(success);
    } catch (ex: any) {
        console.error(`Answer cannot be reloaded (${answer}): ${ex.message}`, ex);
        yield* put(stepperDisplayError(getMessage('EDITOR_RELOAD_IMPOSSIBLE').s));
        yield* call(error, `Answer cannot be reloaded (${answer}): ${ex.message}`);
    }
}

function* taskGetStateEventSaga ({payload: {success}}: ReturnType<typeof taskGetStateEvent>) {
    const currentState = yield getTaskState();
    const strDump = stringify(currentState);
    yield* call(success, strDump);
}

function* taskGetResourcesPostSaga ({payload: {resources, callback}}: ReturnType<typeof taskGetResourcesPost>) {
    yield* call(taskFillResources, resources);

    callback(resources);
}

/**
 * Add a listener on this event in your code to execute actions
 */
function* taskReloadStateEventSaga ({payload: {success, error}}: ReturnType<typeof taskReloadStateEvent>) {
    try {
        yield* call(success);
    } catch (ex: any) {
        yield* call(error, `bad state: ${ex.message}`);
    }
}

function* taskLoadEventSaga ({payload: {views: _views, success, error}}: ReturnType<typeof taskLoadEvent>) {
    const taskParams = yield* call(platformApi.getTaskParams, null, null);
    let {randomSeed, options} = taskParams;
    if (randomSeed) {
        // Fix issue with too large randomSeed that overflow int capacity
        randomSeed = String(randomSeed);
        yield* put(platformTaskRandomSeedUpdated(randomSeed));
    }

    const taskVariant = yield* appSelect(state => state.options.taskVariant);
    const randomTaskVariants = yield* appSelect(state => state.options.randomTaskVariants);
    if (undefined === taskVariant && undefined !== randomTaskVariants) {
        const newTaskVariant = parseInt(randomSeed) % randomTaskVariants + 1;
        yield* put({
            type: ActionTypes.TaskVariantChanged,
            payload: {variant: newTaskVariant},
        });
    }

    try {
        const taskLoadParameters: {level?: TaskLevelName} = {};
        if (options.level) {
            taskLoadParameters.level = options.level;
        }
        yield* put(taskLoad(taskLoadParameters));
        yield* take(taskLoaded);
        yield* call(success);
        yield* fork(windowHeightMonitorSaga, platformApi);
    } catch (ex) {
        console.error(ex);
        yield* call(error, ex.toString());
    }
}

export function* taskGradeAnswerEventSaga ({payload: {answer, answerToken, success, error, updateScore, showResult, useCache}}: ReturnType<typeof taskGradeAnswerEvent>) {
    const state = yield* appSelect();
    if (TaskPlatformMode.RecordingProgress === getTaskPlatformMode(state) && !updateScore) {
        yield* call(success, Number(answer) / recordingProgressSteps, '');
        return;
    }

    try {
        const taskLevels = yield* appSelect(state => state.platform.levels);
        log.getLogger('tests').debug('task levels', taskLevels);
        const {minScore, maxScore} = yield* call(platformApi.getTaskParams, null, null);
        if (taskLevels && Object.keys(taskLevels).length) {
            const versionsScore = {};
            const currentLevel = yield getTaskLevel();
            let currentScore = null;
            let currentMessage = null;
            let currentScoreToken = null;
            const answerObject = JSON.parse(answer);
            log.getLogger('tests').debug('answer data', answer);
            for (let {level} of Object.values(taskLevels)) {
                log.getLogger('tests').debug('level', level, answerObject[level]);

                // For server tasks with JS "data: {easy: {}}" when we want to evaluate correct solutions,
                // we pass the solution without the version, it should work like this too
                if (!answerObject[level] && 1 === Object.keys(taskLevels).length && answerObject.document) {
                    // Copy to avoid a circular reference (answerObject[level] === answerObject)
                    // which breaks the JSON serialization of the answer
                    answerObject[level] = {...answerObject};
                }
                if (!answerObject[level]) {
                    versionsScore[level] = 0;
                    continue;
                }

                log.getLogger('tests').debug('info answer', level);

                // Score is between 0 and 1
                const {score, message, scoreToken} = yield* call([taskGrader, taskGrader.gradeAnswer], {level, answer: answerObject[level], answerToken, useCache});

                versionsScore[level] = score;
                if (level === currentLevel) {
                    currentScore = score;
                    currentMessage = message;
                    currentScoreToken = scoreToken;
                }

                if (updateScore) {
                    yield* put(platformSaveScore({level, score, answer: answerObject[level]}));
                }
            }

            const levelScores = Object.values(taskLevels).map(element => ({
                level: element.level,
                score: versionsScore[element.level],
            }));
            const reconciledScore = computeReconciledScore(levelScores);
            const scoreWithPlatformParameters = minScore + (maxScore - minScore) * reconciledScore;

            if (showResult) {
                yield* put(platformAnswerGraded({score: currentScore, message: currentMessage}));
            }

            log.getLogger('tests').debug('[Tests] Evaluation result', {scoreWithPlatformParameters, currentMessage});
            yield* call(success, scoreWithPlatformParameters, currentMessage, currentScoreToken);
        } else {
            const answerObject = JSON.parse(answer);

            // Score is between 0 and 1
            const {score, message, scoreToken} = yield* call([taskGrader, taskGrader.gradeAnswer], {answer: answerObject, answerToken, useCache});
            const scoreWithPlatformParameters = minScore + (maxScore - minScore) * score;

            if (showResult) {
                yield* put(platformAnswerGraded({score, message}));
            }
            log.getLogger('tests').debug('[Tests] Evaluation result', {scoreWithPlatformParameters, message});
            yield* call(success, scoreWithPlatformParameters, message, scoreToken);
        }
    } catch (ex: any) {
        const message = ex.message === 'Network request failed' ? getMessage('SUBMISSION_RESULTS_CRASHED_NETWORK')
            : (ex.message ? ex.message : ex.toString());
        if (showResult) {
            yield* put(platformAnswerGraded({error: message}));
        }
        console.error(ex);
        if (error) {
            yield* call(error, message);
        }
    }
}

function computeReconciledScore(levelScores: {level: TaskLevelName, score: number}[]) {
    let reconciledScore = 0;
    const topLevel = getTopLevel(levelScores.map(elm => elm.level));
    for (let {level, score} of levelScores) {
        let {scoreCoefficient} = levelScoringData[level];
        if (level === topLevel) {
            scoreCoefficient = 1;
        }
        let versionScore = score * scoreCoefficient;
        reconciledScore = Math.max(reconciledScore, versionScore);
    }

    return reconciledScore;
}

function getTopLevel(levels: TaskLevelName[]) {
    const sortedLevels = levels.sort((a, b) => {
        return levelScoringData[a].stars - levelScoringData[b].stars;
    });

    return sortedLevels[sortedLevels.length - 1];
}

export function getNextLevelIndex(levels: {[key: string]: TaskLevel}, currentLevel: TaskLevelName): number|null {
    const currentLevelIndex = taskLevelsList.indexOf(currentLevel);
    for (let level = currentLevelIndex + 1; level < taskLevelsList.length; level++) {
        if (taskLevelsList[level] in levels) {
            return level;
        }
    }

    return null;
}

function* platformValidateEventSaga({payload: {mode}}: ReturnType<typeof platformValidateEvent>) {
    if (mode == 'nextImmediate' || mode == 'top' || mode == 'log') {
        return;
    }
    if ('cancel' === mode) {
        yield* put(taskReloadAnswerEvent('', () => {}, () => {}));
    } else {
        const answer = stringify(yield* getTaskAnswerAggregated());

        // Grade with updateScore = true and showResult = true
        yield* call(taskGradeAnswerEventSaga, taskGradeAnswerEvent(answer, null, () => {}, () => {}, true, true, true));
    }
}

export interface PlatformTaskGradingParameters {
    level?: TaskLevelName,
    answer?: TaskAnswer,
    answerToken?: string,
    scope?: SubmissionExecutionScope,
    useCache?: boolean,
}

export interface PlatformTaskGradingResult {
    score?: number,
    message?: string,
    error?: string,
    scoreToken?: string,
}

export interface TaskGrader {
    gradeAnswer: (parameters: PlatformTaskGradingParameters) => Generator<Effect, PlatformTaskGradingResult>;
    reloadServerSubmissionFromUserAnswerId: (userAnswerId: string) => Generator<Effect, PlatformTaskGradingResult>;
}

export interface PlatformBundleParameters {
    getTaskAnswer: () => Generator,
    getTaskLevel: () => Generator<unknown, TaskLevelName>,
    getTaskState: () => Generator,
    taskChangeLevel: ActionCreator<Action>,
    taskGrader: TaskGrader,
}

export function setPlatformBundleParameters(parameters: PlatformBundleParameters) {
    getTaskAnswer = parameters.getTaskAnswer;
    getTaskState = parameters.getTaskState;
    getTaskLevel = parameters.getTaskLevel;
    taskChangeLevel = parameters.taskChangeLevel;
    taskGrader = parameters.taskGrader;
}

export default function (bundle: Bundle) {
    bundle.addSaga(function* () {
        yield* takeEvery(taskLoadEvent, taskLoadEventSaga);
        yield* takeEvery(taskGetMetadataEvent, taskGetMetaDataEventSaga);
        yield* takeEvery(taskUnloadEvent, taskUnloadEventSaga);
        yield* takeEvery(taskShowViewsEvent, taskShowViewsEventSaga);
        yield* takeEvery(taskGetViewsEvent, taskGetViewsEventSaga);
        yield* takeEvery(taskUpdateTokenEvent, taskUpdateTokenEventSaga);
        yield* takeEvery(taskGetHeightEvent, taskGetHeightEventSaga);
        yield* takeEvery(taskGetStateEvent, taskGetStateEventSaga);
        yield* takeEvery(taskReloadStateEvent, taskReloadStateEventSaga);
        yield* takeEvery(taskGetAnswerEvent, taskGetAnswerEventSaga);
        yield* takeEvery(taskGradeAnswerEvent, taskGradeAnswerEventSaga);
        yield* takeEvery(taskReloadAnswerEvent, taskReloadAnswerEventSaga);
        yield* takeEvery(taskGetHistoryEvent, taskGetHistoryEventSaga);
        yield* takeEvery(taskReloadHistoryEvent, taskReloadHistoryEventSaga);
        yield* takeEvery(taskGetResourcesPost, taskGetResourcesPostSaga);
        yield* takeEvery(platformTaskLink, linkTaskPlatformSaga);
        yield* takeEvery(platformValidateEvent, platformValidateEventSaga);
    });
}
