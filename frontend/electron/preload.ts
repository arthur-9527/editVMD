import { contextBridge } from "electron";

contextBridge.exposeInMainWorld("editvmdDesktop", {
  platform: process.platform,
  isDesktop: true,
});
