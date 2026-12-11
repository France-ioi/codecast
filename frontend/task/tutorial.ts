import {QuickalgoTaskGridInfos, Task} from './task_types';
import {TaskLevelName, taskLevelsList} from './platform/platform_slice';

const tutorialFrenchStrings = {
    TASK_INSTRUCTIONS_MORE: "Aide",
    TASK_INSTRUCTIONS_LESS: "Fermer l'aide",
};

// Open the documentation only on the first level of the task
function getTutorialDocumentationOpenByDefault(task: Task): boolean|{[level: string]: boolean} {
    const firstLevel = taskLevelsList.find(level => task.data && level in task.data);
    if (!firstLevel) {
        return true;
    }

    return Object.fromEntries(taskLevelsList.map((level: TaskLevelName) => [level, level === firstLevel]));
}

// Prefill the gridInfos of tutorial tasks. Parameters defined by the task take precedence
export function applyTutorialDefaults(task: Task|null, language: string): Task|null {
    if (!task?.gridInfos?.tutorial) {
        return task;
    }

    const gridInfos: QuickalgoTaskGridInfos = {
        ...task.gridInfos,
        conceptViewer: task.gridInfos.conceptViewer ?? false,
        documentationOpenByDefault: task.gridInfos.documentationOpenByDefault ?? getTutorialDocumentationOpenByDefault(task),
        ...('fr' === language ? {taskStrings: {...tutorialFrenchStrings, ...(task.gridInfos.taskStrings ?? {})}} : {}),
    };

    return {...task, gridInfos};
}
