// Ctrl+K (⌘K) on any keyboard layout. VitePress 1.6.4 opens local search on a keydown whose `key` is exactly "k"
// (`onKeyStroke("k")` in VPNavBarSearch.vue), so the shortcut does nothing with Caps Lock on, or on a layout where
// the K key types another letter (Arabic "ن", Russian "л", …). This listener reads the physical key (`code`) and
// opens the same search box by clicking its button; the plain "k" case stays VitePress's own.
// See docs/architecture/docs-site-effect-ui.md §5.1.

const opensSearch = (event: KeyboardEvent): boolean =>
	(event.ctrlKey || event.metaKey) && !event.altKey && event.code === "KeyK" && event.key !== "k"

/** Installs the listener once per page load; a no-op outside a browser (the docs' server render). */
export const installSearchShortcut = (): void => {
	if (typeof window === "undefined") return
	window.addEventListener(
		"keydown",
		(event) => {
			if (!opensSearch(event) || document.querySelector(".VPLocalSearchBox") !== null) return
			const button = document.querySelector<HTMLButtonElement>("#local-search button")
			if (button === null) return
			event.preventDefault()
			button.click()
		},
		{ capture: true }
	)
}
