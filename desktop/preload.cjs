// Narrow bridge for the HUD renderer. No Node access is exposed to the page.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("ompHud", {
	close: () => ipcRenderer.send("hud:close"),
	dock: () => ipcRenderer.send("hud:dock"),
	restore: () => ipcRenderer.send("hud:restore"),
	resize: (width, height) => {
		const header = document.querySelector(".hud-head")?.getBoundingClientRect();
		const actions = document.querySelector(".hud-actions")?.getBoundingClientRect();
		const dragHandle = header && actions && {
			x: header.left, y: header.top, rightInset: window.innerWidth - actions.left, height: header.height,
		};
		ipcRenderer.send("hud:resize", { width, height, dragHandle });
	},
	togglePin: () => ipcRenderer.invoke("hud:toggle-pin"),
	openFull: url => ipcRenderer.send("hud:open-full", url),
	state: () => ipcRenderer.invoke("hud:state"),
	onVisibility: listener => {
		const onVisibility = (_event, visible) => listener(visible);
		ipcRenderer.on("hud:visibility", onVisibility);
		return () => ipcRenderer.removeListener("hud:visibility", onVisibility);
	},
	glassSource: refresh => ipcRenderer.invoke("hud:glass-source", refresh),
});
