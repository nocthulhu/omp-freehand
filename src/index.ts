import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import freehand from "./core.ts";
export default function plugin(pi:ExtensionAPI){return freehand(pi,{nativeSettings:true});}
