import React from 'react';
import {Button} from '@blueprintjs/core';
import {Menu, Lightbulb, Help} from '@blueprintjs/icons';
import {FullscreenButton} from "../common/FullscreenButton";
import {useAppSelector} from "../hooks";
import {ActionTypes as CommonActionTypes, ActionTypes} from "../common/actionTypes";
import {useDispatch} from "react-redux";
import {Screen} from '../common/screens';
import {selectAvailableHints} from './hints/hints_selectors';
import {selectShowDocumentation} from './documentation/doc';
import {getMessage} from '../lang/messages';

interface MenuIconsTaskProps {
    menuOpen?: boolean,
    toggleMenu: () => void,
    toggleDocumentation: () => void,
}

export function MenuIconsTask(props: MenuIconsTaskProps) {
    const showDocumentation = useAppSelector(selectShowDocumentation);
    const showFullScreen = useAppSelector(state => state.options.showFullScreen);
    const showMenu = useAppSelector(state => state.options.showMenu);
    const showHints = useAppSelector(state => selectAvailableHints(state).length > 0 || state.options.codeHelp?.enabled);
    const fullScreenActive = useAppSelector(state => state.fullscreen.editorFullScreen);
    const screen = useAppSelector(state => state.screen);

    const dispatch = useDispatch();

    const toggleDocumentation = () => {
        if (fullScreenActive) {
            dispatch({type: ActionTypes.FullscreenLeave});
        }
        props.toggleDocumentation();
    }

    const toggleHints = () => {
        const newScreen = Screen.Hints === screen ? null : Screen.Hints;
        dispatch({type: CommonActionTypes.AppSwitchToScreen, payload: {screen: newScreen}});
    };

    return (
        <div className="menu-task-elements">
            {showFullScreen && <div className="menu-task-element is-blue">
                <FullscreenButton />
            </div>}
            {showDocumentation && <div className="menu-task-element is-blue">
                <Button onClick={toggleDocumentation} icon={<Help/>} title={getMessage('MENU_DOCUMENTATION')}/>
            </div>}
            {showHints && <div className="menu-task-element is-blue">
                <Button onClick={toggleHints} icon={<Lightbulb/>} title={getMessage('MENU_HINTS')}/>
            </div>}
            {showMenu && <div className="menu-task-element">
                <Button onClick={props.toggleMenu} icon={<Menu/>} title={getMessage(props.menuOpen ? 'MENU_CLOSE' : 'MENU_OPEN')}/>
            </div>}
        </div>
    );
}
