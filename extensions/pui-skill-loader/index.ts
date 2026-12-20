import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { defaultPythonIO, registerPuiSkillLoader } from "./core.ts";

export default function puiSkillLoader(pi: ExtensionAPI) {
  defaultPythonIO(process.platform, process.env);
  registerPuiSkillLoader(pi, Type);
}
