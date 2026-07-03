import React, {useCallback, useEffect, useRef, useState} from 'react';
import classnames from 'classnames';
import {addAutocompletion} from "./editor_autocompletion";
import {Range, TextBufferState} from './buffer_types';
import {DraggableBlockItem, getContextBlocksDataSelector} from "../task/blocks/blocks";
import {useAppSelector} from "../hooks";
import {useDrop} from "react-dnd";
import log from 'loglevel';
import {quickAlgoLibraries} from '../task/libs/quick_algo_libraries_model';
import {BlockType} from '../task/blocks/block_types';
import {bufferClearBlocksToInsert, bufferClearDeltasToApply, bufferClearFocus, bufferClearGoToEnd} from './buffers_slice';
import {batch, useDispatch} from 'react-redux';
import {documentToString} from './document';
import debounce from 'lodash/debounce';
import {useCursorPositionTracking} from '../task/layout/cursor_tracking';
import {CursorPoint, CursorPosition} from '../task/layout/actionTypes';
import {ComputedSourceHighlight, SourceHighlightRange} from '../stepper';
import {getMessage} from '../lang/messages';
import {callPlatformLog} from '../submission/submission_actions';
import {AI_PROTECTION_CLIPBOARD_KEY} from '../utils/ai_protection';

export interface EditorProps {
    name?: string,
    state?: TextBufferState,
    readOnly?: boolean,
    shield?: boolean,
    theme?: string,
    mode?: string,
    width?: any,
    height?: any,
    highlights?: ComputedSourceHighlight[]|null,
    hasAutocompletion?: boolean,
    hasScrollMargin?: boolean,
    onInit?: Function,
    onSelect?: Function,
    onEdit?: Function,
    onEditPlain?: Function,
    onScroll?: Function,
    onDropBlock?: Function,
    content?: string,
    errorHighlight?: Range|null,
    infoHighlight?: Range|null,
    hideGutter?: boolean,
    showPrintMargin?: boolean,
    highlightActiveLine?: boolean,
    maxLines?: number,
    dragEnabled?: boolean,
    hideCursor?: boolean,
    goToEndOnChange?: boolean,
}

function toRange(selection) {
    const AceRange = window.ace.acequire('ace/range').Range;

    return new AceRange(
        selection.start.row, selection.start.column,
        selection.end.row, selection.end.column
    );
}

function samePosition(p1, p2) {
    return p1 && p2 && p1.row == p2.row && p1.column == p2.column;
}

function sameSelection(s1, s2) {
    if (typeof s1 !== typeof s2 || !!s1 !== !!s2) {
        return false;
    }

    // Test for same object (and also null).
    if (s1 === s2) {
        return true;
    }

    return samePosition(s1.start, s2.start) && samePosition(s1.end, s2.end);
}

function readStoredClipboard(): string {
    try {
        return localStorage.getItem(AI_PROTECTION_CLIPBOARD_KEY) ?? '';
    } catch (e) {
        return '';
    }
}

export function Editor(props: EditorProps) {
    const [willUpdateSelection, setWillUpdateSelection] = useState(false);

    const editor = useRef(null);
    const mute = useRef(false);
    const selection = useRef(null);
    const markers = useRef<{[className: string]: any[]}>({});
    const scrollTop = useRef(0);
    const firstVisibleRow = useRef(0);

    const dispatch = useDispatch();

    const context = quickAlgoLibraries.getContext(null, 'main');
    const availableBlocks = useAppSelector(state => context && 'text' !== props.mode ? getContextBlocksDataSelector({state, context}) : null);
    const zoomLevel = useAppSelector(state => state.layout.zoomLevel);
    const contextStrings = useAppSelector(state => state.task.contextStrings);
    const aiProtectionOptions = useAppSelector(state => state.task.currentTask?.gridInfos?.aiProtection ?? {});

    const refEditor = useRef(null);
    const batchEdits = useRef([]);

    log.getLogger('editor').debug('[buffer] re-render editor', props.name, props.state);

    const scrollOnLastLines = () => {
        const ace = editor.current;
        const cursorDistanceToBottom = ace.renderer.$size.scrollerHeight + ace.renderer.session.getScrollTop() - ace.renderer.$cursorLayer.getPixelPosition().top;
        if (cursorDistanceToBottom < 120) {
            ace.renderer.session.setScrollTop(ace.renderer.session.getScrollTop() + 120 - cursorDistanceToBottom);
        }
    }

    /*
      Performance fix: Ace fires many redundant selection events, so we wait
      until the next animation frame before querying the selection and firing
      the onSelect callback.
    */
    const onSelectionChanged = () => {
        if (mute.current || willUpdateSelection) {
            return;
        }
        // const isUserChange = editor.curOp && editor.curOp.command.name;
        setWillUpdateSelection(true);
        window.requestAnimationFrame(() => {
            setWillUpdateSelection(false);
            const selection_ = editor.current.selection.getRange();
            if (sameSelection(selection.current, selection_))
                return;
            log.getLogger('editor').debug('new selection', selection.current, selection_);
            selection.current = selection_;
            if (props.onSelect) {
                props.onSelect(selection_);
            }
            if (props.hasScrollMargin) {
                // Try to scroll if needed
                scrollOnLastLines();
            }
        });
    };

    const debouncedOnEdit = () => {
        const editsToBatch = [...batchEdits.current];
        batchEdits.current = [];
        batch(() => {
            for (let edit of editsToBatch) {
                props.onEdit(edit);
            }
        });
    }

    // We want to batch all edits that happen during the same frame
    // For example when we press enter, Ace auto-adds a tabulation if we were in a function or a condition
    const doBatchEdits = useCallback(debounce(debouncedOnEdit, 0), []);

    const onTextChanged = (edit) => {
        if (mute.current || !props.onEdit) {
            return;
        }
        // The callback must not trigger a rendering of the Editor.
        log.getLogger('editor').debug('do edit', edit);
        batchEdits.current.push(edit);
        doBatchEdits();
    };

    const onAfterRender = () => {
        if (mute.current) {
            return;
        }
        const scrollTop_ = editor.current.getSession().getScrollTop();
        if (scrollTop.current !== scrollTop_) {
            log.getLogger('editor').debug('buffer after render', props.name, {scrollTop: scrollTop.current, scrollTop_});
            scrollTop.current = scrollTop_;
            const {onScroll} = props;
            if (typeof onScroll === 'function') {
                const firstVisibleRow_ = editor.current.getFirstVisibleRow();
                if (firstVisibleRow.current !== firstVisibleRow_) {
                    firstVisibleRow.current = firstVisibleRow_;
                    onScroll(firstVisibleRow_);
                }
            }
        }
    };

    const wrapModelToEditor = (cb) => {
        if (!editor.current) {
            return;
        }
        mute.current = true;
        try {
            cb();
        } finally {
            mute.current = false;
        }
    };

    const applyDeltas = (deltas) => {
        wrapModelToEditor(() => {
            editor.current.session.doc.applyDeltas(deltas);
        });
    };

    const scrollToLine = (newFirstVisibleRow) => {
        wrapModelToEditor(() => {
            if (newFirstVisibleRow === firstVisibleRow.current) {
                return;
            }

            newFirstVisibleRow = newFirstVisibleRow ?? 0;
            editor.current.resize(true);
            firstVisibleRow.current = newFirstVisibleRow;
            editor.current.scrollToLine(newFirstVisibleRow);
            scrollTop.current = editor.current.getSession().getScrollTop();
        });
    };

    const goToEnd = () => {
        log.getLogger('editor').debug('do go to end', props.name);
        if (!editor.current) {
            return;
        }

        editor.current.gotoLine(Infinity, Infinity, false);
    }

    const insert = (text, pos = null, snippet = false, newLineBefore = false, newLineAfter = false) => {
        if (!editor.current) {
            return;
        }

        const AceRange = window.ace.acequire('ace/range').Range;

        let cursorPosition = pos ? pos : editor.current.getCursorPosition();
        // const textAfter = editor.current.session.doc.getTextRange(new Range(cursorPosition.row, cursorPosition.column, Infinity, Infinity));
        const indentationCurrentLine = editor.current.session.doc.getLine(cursorPosition.row).search(/\S|$/);
        const textBeforeOnLine = editor.current.session.doc.getTextRange(new AceRange(cursorPosition.row, 0, cursorPosition.row, cursorPosition.column));
        const hasTextBeforeOnLine = textBeforeOnLine && textBeforeOnLine.trim().length;

        if (snippet) {
            if (hasTextBeforeOnLine && newLineBefore) {
                editor.current.session.insert(cursorPosition, "\n" + ' '.repeat(indentationCurrentLine));
            }
            cursorPosition = editor.current.getCursorPosition();
            editor.current.insertSnippet(text, cursorPosition);
            cursorPosition = editor.current.getCursorPosition();
            if (newLineAfter && -1 === text.indexOf('${')) {
                editor.current.session.insert(cursorPosition, "\n" + ' '.repeat(indentationCurrentLine));
            }
        } else {
            const textToInsert = (newLineBefore ?  "\n" + ' '.repeat(indentationCurrentLine) : "") + text + (newLineAfter ? "\n" + ' '.repeat(indentationCurrentLine) : "");
            editor.current.session.insert(cursorPosition, textToInsert);
        }
        editor.current.focus();
    }

    const resize = () => {
        if (!editor.current) {
            return;
        }

        editor.current.resize(true);
    };

    const doSetSelection = (selection_) => {
        const AceRange = window.ace.acequire('ace/range').Range;

        wrapModelToEditor(() => {
            if (sameSelection(selection.current, selection_)) {
                return;
            }
            log.getLogger('editor').debug('[buffer] selection changed, apply new selection', selection);
            selection.current = selection_;
            if (selection_ && selection_.start && selection_.end) {
                editor.current.selection.setRange(toRange(selection_));
            } else {
                editor.current.selection.setRange(new AceRange(0, 0, 0, 0));
            }
        });
    };

    const highlight = (range: Range|null, className = 'code-highlight', add: boolean = false) => {
        log.getLogger('editor').debug('[editor] make highlight', {name: props.name, range, className});
        wrapModelToEditor(() => {
            const session = editor.current.session;
            if (!add) {
                clearHighlights(className);
            }
            if (range && range.start && range.end) {
                // Add (and save) the marker.
                if (!(className in markers.current)) {
                    markers.current[className] = [];
                }
                markers.current[className].push(session.addMarker(toRange(range), className, 'text'));
                if (!props.shield) {
                    /* Also scroll so that the line is visible.  Skipped if the editor has
                       a shield (preventing user input) as this means playback is active,
                       and scrolling is handled by individual events. */
                    editor.current.scrollToLine(range.end.row, /*center*/true, /*animate*/true);
                }
            }
        });
    };

    const clearHighlights = (className: string) => {
        if (markers.current && className in markers.current) {
            const session = editor.current.session;
            for (let classMarker of markers.current[className]) {
                session.removeMarker(classMarker);
            }
            delete markers.current[className];
        }
    }

    const initEditor = () => {
        if (props.hasAutocompletion && availableBlocks && contextStrings) {
            addAutocompletion(availableBlocks, contextStrings);
        }
        const session = editor.current.getSession();
        session.setUseWorker(false);
        editor.current.$blockScrolling = Infinity;
        // editor.setBehavioursEnabled(false);
        editor.current.setTheme(`ace/theme/${props.theme || 'textmate'}`);
        session.setMode(`ace/mode/${props.mode || 'text'}`);
        editor.current.setFontSize(Math.round(18 * zoomLevel) + 'px');
        editor.current.setOptions({
            readOnly: !!props.readOnly,
            enableBasicAutocompletion: props.hasAutocompletion,
            enableLiveAutocompletion: props.hasAutocompletion,
            enableSnippets: false,
            dragEnabled: props.dragEnabled,
            ...(props.maxLines ? {maxLines: props.maxLines}: {}),
        });
        if (props.hasScrollMargin) {
            editor.current.setOption("scrollPastEnd", 0.1);
            editor.current.renderer.setScrollMargin(0, 80);
        }
        if (props.hideGutter) {
            editor.current.renderer.setShowGutter(false);
        }

        const {onInit, onSelect, onEdit} = props;

        if (typeof onInit === 'function') {
            onInit();
        }

        if (typeof onSelect === 'function') {
            session.selection.on("changeCursor", onSelectionChanged, true);
            session.selection.on("changeSelection", onSelectionChanged, true);
        }
        if (typeof onEdit === 'function') {
            session.on("change", onTextChanged);
        }

        // if (undefined !== props.content) {
        //     reset(TextBufferHandler.documentFromString(String(null !== props.content ? props.content : '')));
        // }

        // @ts-ignore
        editor.current.renderer.on("afterRender", onAfterRender);
        editor.current.commands.addCommand({
            name: "escape",
            bindKey: {
                win: "Esc",
                mac: "Esc",
                sender: "htmleditor"
            },
            exec: function(editor) {
                editor.blur();
            }
        });

        if (props.hasAutocompletion) {
            // @ts-ignore
            let completer = editor.current.completer;
            // we resize the completer window, because some functions are too big so we need more place:
            if (!completer) {
                // make sure completer is initialized
                editor.current.execCommand("startAutocomplete");
                // @ts-ignore
                completer = editor.current.completer;
                completer?.detach();
            }
            if (completer && completer.popup) {
                completer.popup.container.style.width = "22%";
            }

            // removal of return for autocomplete
            if (completer && completer.keyboardHandler.commandKeyBinding.return)
                delete completer.keyboardHandler.commandKeyBinding.return;
        }

        /* // Export ACE editors for debugging purposes:
        window.editors = window.editors || {};
        window.editors[buffer] = editor; */

        /* Force a resize, the editor will not work properly otherwise. */
        setTimeout(function() {
            editor.current.resize(true);
        }, 0);
    }

    useEffect(() => {
        const editorObject = window.ace.edit(refEditor.current);
        log.getLogger('editor').debug('create editor', editorObject);
        editor.current = editorObject;
        initEditor();
    }, []);

    useEffect(() => {
        if (!editor.current) {
            return undefined;
        }

        // Ace intercepts paste on its own hidden textarea and inserts the text programmatically,
        // so a DOM 'paste' listener with preventDefault() can't stop it. Instead we hook Ace's
        // own 'paste' event, whose `e.text` we can mutate before Ace inserts it.
        const handlePaste = (e: {text: string}) => {
            if (aiProtectionOptions.logPaste) {
                dispatch(callPlatformLog(['ai_protection', 'paste_code', e.text], 'force'));
            }
            if (aiProtectionOptions.disableExternalCopyPaste) {
                // Ignore the OS clipboard and insert our internal clipboard instead.
                e.text = readStoredClipboard();
            }
        };

        editor.current.on('paste', handlePaste);

        // When external paste is disabled, the OS clipboard must be ignored entirely and
        // we always insert our internal clipboard. Ace only fires its 'paste' event when the
        // OS clipboard is non-empty (see TextInput.onPaste: `if (data) host.onPaste(...)`), so
        // an empty OS clipboard would insert nothing. Bind the paste shortcut directly and
        // route it through editor.onPaste() so it works regardless of the OS clipboard state.
        // Intercepting the keybinding also prevents the native paste, avoiding a double insert.
        let pasteCommand;
        if (aiProtectionOptions.disableExternalCopyPaste) {
            pasteCommand = {
                name: 'aiProtectionPaste',
                bindKey: {win: 'Ctrl-V', mac: 'Command-V'},
                exec: (ed) => ed.onPaste(readStoredClipboard()),
            };
            editor.current.commands.addCommand(pasteCommand);
        }

        return () => {
            editor.current.off('paste', handlePaste);
            if (pasteCommand) {
                editor.current.commands.removeCommand(pasteCommand);
            }
        };
    }, [aiProtectionOptions]);

    useEffect(() => {
        if (editor.current) {
            editor.current.setReadOnly(props.readOnly);
        }
    }, [props.readOnly]);

    useEffect(() => {
        if (editor.current) {
            editor.current.setFontSize(Math.round(18 * zoomLevel) + 'px');
        }
    }, [zoomLevel]);

    useEffect(() => {
        if (editor.current) {
            editor.current.setAutoScrollEditorIntoView(!props.shield);
        }
    }, [props.shield]);

    useEffect(() => {
        if (editor.current) {
            const session = editor.current.getSession();
            session.setMode(`ace/mode/${props.mode || 'text'}`);
        }
    }, [props.mode]);

    useEffect(() => {
        if (editor.current) {
            editor.current.setTheme(`ace/theme/${props.theme || 'textmate'}`);
        }
    }, [props.theme]);

    useEffect(() => {
        if (editor.current) {
            editor.current.setHighlightActiveLine(false !== props.highlightActiveLine);
        }
    }, [props.highlightActiveLine]);

    useEffect(() => {
        if (editor.current) {
            editor.current.setShowPrintMargin(false !== props.showPrintMargin);
        }
    }, [props.showPrintMargin]);

    useEffect(() => {
        if (editor.current) {
            editor.current.renderer.$cursorLayer.element.style.display = props.hideCursor ? "none" : 'block';
        }
    }, [props.hideCursor]);

    useEffect(() => {
        if (editor.current && availableBlocks) {
            addAutocompletion(availableBlocks, contextStrings);
        }
    }, [availableBlocks, contextStrings]);

    useEffect(() => {
        const deltasToApply = props.state?.actions?.deltasToApply;
        log.getLogger('editor').debug('[editor] new deltas to apply', deltasToApply);
        if (!deltasToApply || !Object.keys(deltasToApply.elements).length) {
            return;
        }

        dispatch(bufferClearDeltasToApply({buffer: props.name, ids: Object.keys(deltasToApply.elements)}));
        applyDeltas(JSON.parse(JSON.stringify(Object.values(deltasToApply.elements))));
    }, [props.state?.actions?.deltasToApply]);

    useEffect(() => {
        log.getLogger('editor').debug('[buffer] update props content', {name: props.name, content: props.content});

        const newDocument = props.state?.document;
        let value = documentToString(newDocument);
        if (undefined !== props.content) {
            value = props.content;
        }
        if (value === editor.current.getSession().getValue()) {
            return;
        }

        log.getLogger('editor').debug('[buffer] document update', {value, oldValue: editor.current.getSession().getValue()});

        wrapModelToEditor(() => {
            // if (props.onEditPlain) {
            //     props.onEditPlain(TextBufferHandler.documentFromString(value));
            // }
            editor.current.getSession().setValue(value);
            editor.current.resize(true);
            firstVisibleRow.current = props.state?.firstVisibleRow;
            if (props.goToEndOnChange) {
                goToEnd();
            } else {
                editor.current.scrollToLine(props.state?.firstVisibleRow ?? 0);
            }
            scrollTop.current = editor.current.getSession().getScrollTop();
            log.getLogger('editor').debug('[buffer] done reset', {name: props.name, firstVisibleRow: firstVisibleRow.current, scrollTop: editor.current.getSession().getScrollTop()})
            // Clear a previously set marker, if any.
            if (markers.current && Object.keys(markers.current).length) {
                for (let [className, classMarkers] of Object.entries<any>(markers.current)) {
                    for (let classMarker of classMarkers) {
                        editor.current.session.removeMarker(classMarker);
                    }
                    delete markers.current[className];
                }
            }
        });
    }, [props.content, props.state?.document]);

    useEffect(() => {
        const blocksToInsert = props.state?.actions?.blocksToInsert;
        if (!blocksToInsert || !Object.keys(blocksToInsert.elements).length) {
            return;
        }

        dispatch(bufferClearBlocksToInsert({buffer: props.name, ids: Object.keys(blocksToInsert.elements)}));
        for (let {block, pos} of Object.values(blocksToInsert.elements)) {
            let insertNewLineBefore = false;
            let insertNewLineAfter = false;
            if (((BlockType.Function === block.type || BlockType.ClassFunction === block.type) && !block.yieldsValue) || BlockType.Directive === block.type) {
                insertNewLineBefore = insertNewLineAfter = true;
            }
            if (BlockType.Token === block.type && block.snippet && -1 !== block.snippet.indexOf('${')) {
                insertNewLineBefore = true;
            }

            if (block.snippet) {
                insert(block.snippet, pos ? pos : null, true, insertNewLineBefore, insertNewLineAfter);
            } else {
                insert(block.code, pos ? pos : null, false, insertNewLineBefore, insertNewLineAfter);
            }
        }
    }, [props.state?.actions?.blocksToInsert]);

    useEffect(() => {
        const selection = props.state?.selection;
        doSetSelection(selection);
    }, [props.state?.selection]);

    useEffect(() => {
        clearHighlights('code-highlight');
        clearHighlights('other-thread-highlight');
        if (props.highlights) {
            let add = false;
            for (let highlightElement of props.highlights) {
                highlight((highlightElement.highlight as SourceHighlightRange).range, highlightElement.className, add);
                add = true;
            }
        }
    }, [props.highlights]);

    useEffect(() => {
        highlight(props.errorHighlight, 'error-highlight');
    }, [props.errorHighlight]);

    useEffect(() => {
        highlight(props.infoHighlight, 'info-highlight');
    }, [props.infoHighlight]);

    useEffect(() => {
        if (0 < props.state?.actions?.goToEnd) {
            goToEnd();
            dispatch(bufferClearGoToEnd({buffer: props.name}));
        }
    }, [props.state?.actions?.goToEnd]);

    useEffect(() => {
        if (!(0 < props.state?.actions?.focus)) {
            return;
        }
        dispatch(bufferClearFocus({buffer: props.name}));

        // Wait for the editor to be laid out (it may have just been mounted, e.g. after a view change)
        window.requestAnimationFrame(() => {
            if (!editor.current || props.readOnly) {
                return;
            }

            // When the task is inside an iframe, the iframe window must get the focus first,
            // otherwise focusing the Ace textarea has no effect
            try {
                window.focus();
            } catch (e) {
            }

            editor.current.resize(true);
            editor.current.focus();
        });
    }, [props.state?.actions?.focus]);

    useEffect(() => {
        if (0 < props.state?.actions?.resize) {
            resize();
            return;
        }
    }, [props.state?.actions?.resize]);

    useEffect(() => {
        scrollToLine(props.state?.firstVisibleRow);
    }, [props.state?.firstVisibleRow]);

    const {width, height, shield} = props;

    const [, drop] = useDrop(() => ({
        accept: ['block'],
        drop(item: DraggableBlockItem, monitor) {
            const offset = monitor.getClientOffset();
            // noinspection JSVoidFunctionReturnValueUsed
            const pos = editor.current.renderer.screenToTextCoordinates(offset.x, offset.y);
            if (props.onDropBlock) {
                props.onDropBlock(item.block, pos);
            }
        },
        hover(item, monitor) {
            const offset = monitor.getClientOffset();
            // noinspection JSVoidFunctionReturnValueUsed
            const pos = editor.current.renderer.screenToTextCoordinates(offset.x, offset.y);
            editor.current.moveCursorTo(pos.row, pos.column);
            editor.current.selection.clearSelection();
        },
    }));

    const dropRef = useRef<HTMLDivElement>(null);
    drop(dropRef);

    useCursorPositionTracking(`editor:${props.name}`, (absPoint: CursorPoint): Pick<CursorPosition, 'editorCaret' | 'posToEditorCaret'> => {
        const editorCaret = editor.current.renderer.screenToTextCoordinates(absPoint.x, absPoint.y);
        const caretPosition = editor.current.renderer.textToScreenCoordinates(editorCaret.row, editorCaret.column);

        return {
            editorCaret: editorCaret,
            posToEditorCaret: {
                x: Math.round(absPoint.x - caretPosition.pageX),
                y: Math.round(absPoint.y - caretPosition.pageY),
            },
        };
    }, (cursorPosition: CursorPosition) => {
        if (!cursorPosition.editorCaret) {
            return null;
        }

        const editorCaret = cursorPosition.editorCaret;
        const caretPosition = editor.current.renderer.textToScreenCoordinates(editorCaret.row, editorCaret.column);

        return {
            x: caretPosition.pageX + cursorPosition.posToEditorCaret.x,
            y: caretPosition.pageY + cursorPosition.posToEditorCaret.y,
        };
    });

    return (
        <div className="editor cursor-main-zone" data-cursor-zone={`editor:${props.name}`} data-cursor-self-handling="" style={{width: width, height: height}} ref={dropRef}>
            <div className="editor-frame" ref={refEditor}/>
            <div
                className={classnames(['editor-shield', shield && 'editor-shield-up'])}
                title={getMessage('PROGRAM_CANNOT_BE_MODIFIED_WHILE_RUNNING')}
            />
        </div>
    );
}

