// The Settings config-file editor: CodeMirror 6 with YAML highlighting,
// line numbers, undo, search, and the config's problems shown inline
// (squiggles + gutter markers) from parseConfig().

import {
	EditorView, EditorState, basicSetup, keymap, indentWithTab, yamlLanguage, oneDark, linter, lintGutter,
} from "../../vendor/deps/dist/deps.mjs";

export class ConfigEditor {
	/**
	 * @param {object} o
	 * @param {string} o.text      initial text
	 * @param {() => Array<{from,to,severity,message}>} o.lint  the current problems (computed by onChange's owner)
	 * @param {(text: string) => void} o.onChange  called (debounced) after edits
	 */
	constructor({ text, lint, onChange }) {
		this.onChange = onChange;
		this.timer = 0;
		this.quiet = false;
		this.view = new EditorView({
			state: EditorState.create({
				doc: text,
				extensions: [
					basicSetup,
					keymap.of([indentWithTab]),
					EditorState.tabSize.of(2),
					yamlLanguage(),
					oneDark,
					lintGutter(),
					linter(() => {
						this.flush();
						const len = this.view.state.doc.length;
						return lint().map((p) => ({
							from: Math.min(p.from, len),
							to: Math.min(Math.max(p.to, p.from), len),
							severity: p.severity,
							message: p.message,
						}));
					}, { delay: 300 }),
					EditorView.updateListener.of((u) => {
						if (!u.docChanged || this.quiet) return;
						clearTimeout(this.timer);
						this.timer = setTimeout(() => this.flush(), 200);
					}),
					EditorView.theme({ "&": { height: "100%" }, ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" } }),
				],
			}),
		});
		this.dom = this.view.dom;
		this.dom.classList.add("configeditor");
	}

	get text() {
		return this.view.state.doc.toString();
	}

	/** Push pending edits to the owner now. */
	flush() {
		clearTimeout(this.timer);
		this.onChange(this.text);
	}

	/** Replace the text (form edits, a loaded file); `user` makes it undoable and reported like typing. */
	setText(text, user = false) {
		if (text === this.text) return;
		this.quiet = !user;
		this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: text }, userEvent: user ? "input.paste" : undefined });
		this.quiet = false;
		if (user) this.flush();
	}

	/** Called after the editor's element is (re)attached to the page. */
	mounted() {
		this.view.requestMeasure();
	}

	select(from, to) {
		const len = this.view.state.doc.length;
		this.view.dispatch({ selection: { anchor: Math.min(from, len), head: Math.min(to, len) }, scrollIntoView: true });
		this.view.focus();
	}

	destroy() {
		clearTimeout(this.timer);
		this.view.destroy();
	}
}
