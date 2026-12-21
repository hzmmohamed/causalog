// The docs' theme: VitePress's default, plus the in-browser demos (`demo.md`, `demo/live.md`). Each demo is an async
// component, so its code (Effect, the library, the stores) loads only on the page that renders it.
import DefaultTheme from "vitepress/theme"
import { defineAsyncComponent } from "vue"
import type { Theme } from "vitepress"

import { installSearchShortcut } from "./searchShortcut.ts"
import "./diagram.css"

export default {
	extends: DefaultTheme,
	enhanceApp({ app }) {
		installSearchShortcut()
		app.component(
			"GraphDemo",
			defineAsyncComponent(() => import("./demo/Demo.vue"))
		)
		app.component(
			"LiveDemo",
			defineAsyncComponent(() => import("./live/LiveDemo.vue"))
		)
	},
} satisfies Theme
