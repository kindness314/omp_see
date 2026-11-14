// Narrow bridge for the HUD renderer. No Node access is exposed to the page.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("ompHud", {
	close: () => ipcRenderer.send("hud:close"),
	dock: () => ipcRenderer.send("hud:dock"),
	restore: () => ipcRenderer.send("hud:restore"),
	resize: (width, height) => ipcRenderer.send("hud:resize", { width, height }),
	togglePin: () => ipcRenderer.invoke("hud:toggle-pin"),
	openFull: url => ipcRenderer.send("hud:open-full", url),
	state: () => ipcRenderer.invoke("hud:state"),
	glassSource: () => ipcRenderer.invoke("hud:glass-source"),
});
