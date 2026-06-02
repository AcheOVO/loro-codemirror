import { Annotation, type ChangeSpec } from "@codemirror/state";
import { EditorView, type PluginValue, ViewUpdate } from "@codemirror/view";
import {
    LoroDoc,
    type LoroEventBatch,
    type LoroEvent,
    LoroText,
    type Subscription,
    type TextDiff,
} from "loro-crdt";

export const loroSyncAnnotation = Annotation.define();

export class LoroSyncPluginValue implements PluginValue {
    sub?: Subscription;
    private isInitDispatch = false;
    constructor(
        private view: EditorView,
        private doc: LoroDoc,
        private getTextFromDoc: (doc: LoroDoc) => LoroText
    ) {
        this.sub = doc.subscribe(this.onRemoteUpdate);
        Promise.resolve().then(() => {
            this.isInitDispatch = true;
            const currentText = this.view.state.doc.toString();
            const text = this.getTextFromDoc(this.doc);
            if (currentText === text.toString()) {
                return;
            }
            view.dispatch({
                changes: [
                    {
                        from: 0,
                        to: this.view.state.doc.length,
                        insert: text.toString(),
                    },
                ],
            });
        });
    }

    private dispatchFullReplace() {
        const nextText = this.getTextFromDoc(this.doc).toString();
        if (this.view.state.doc.toString() === nextText) {
            return;
        }
        this.view.dispatch({
            changes: [
                {
                    from: 0,
                    to: this.view.state.doc.length,
                    insert: nextText,
                },
            ],
            annotations: [loroSyncAnnotation.of(this)],
        });
    }

    onRemoteUpdate = (e: LoroEventBatch) => {
        if (e.by === "local") {
            return;
        }
        if (e.by === "checkout") {
            // TODO: better handle checkout
            this.dispatchFullReplace();
            return;
        }
        if (e.by === "import") {
            const text = this.getTextFromDoc(this.doc);
            const textEvents: Array<LoroEvent & { diff: TextDiff }> = [];
            for (const event of e.events) {
                if (event.diff.type === "text" && event.target === text.id) {
                    textEvents.push(event as LoroEvent & { diff: TextDiff });
                }
            }

            // Complex import batches are safer to reconcile by final state.
            if (textEvents.length !== 1) {
                this.dispatchFullReplace();
                return;
            }

            const textDiff = textEvents[0].diff.diff;
            let changes: ChangeSpec[] = [];
            let pos = 0;
            for (const delta of textDiff) {
                if (delta.insert) {
                    changes.push({
                        from: pos,
                        to: pos,
                        insert: delta.insert,
                    });
                } else if (delta.delete) {
                    changes.push({
                        from: pos,
                        to: pos + delta.delete,
                    });
                    pos += delta.delete;
                } else if (delta.retain != null) {
                    pos += delta.retain;
                }
            }

            if (changes.length === 0) {
                return;
            }

            this.view.dispatch({
                changes,
                annotations: [loroSyncAnnotation.of(this)],
            });

            // Keep CM text converged with Loro text even if delta translation misses edge cases.
            if (this.view.state.doc.toString() !== text.toString()) {
                this.dispatchFullReplace();
            }
        }
    };

    update(update: ViewUpdate): void {
        if (this.isInitDispatch) {
            this.isInitDispatch = false;
            return;
        }

        if (
            !update.docChanged ||
            (update.transactions.length > 0 &&
                (update.transactions[0].annotation(loroSyncAnnotation) ===
                    this ||
                    update.transactions[0].annotation(loroSyncAnnotation) ===
                        "undo"))
        ) {
            return;
        }
        let adj = 0;
        update.changes.iterChanges((fromA, toA, fromB, toB, insert) => {
            const insertText = insert.sliceString(0, insert.length, "\n");
            if (fromA !== toA) {
                this.getTextFromDoc(this.doc).delete(fromA + adj, toA - fromA);
            }
            if (insertText.length > 0) {
                this.getTextFromDoc(this.doc).insert(fromA + adj, insertText);
            }
            adj += insertText.length - (toA - fromA);
        });
        this.doc.commit();
    }

    destroy(): void {
        this.sub?.();
        this.sub = undefined;
    }
}
