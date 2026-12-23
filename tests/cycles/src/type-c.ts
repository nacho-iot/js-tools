import type TypeD from "./type-d.js";
import { type OnlyType } from "./type-e.js";

export const c = "c";

export interface TypeC {
    d?: TypeD;
    e?: OnlyType;
}
