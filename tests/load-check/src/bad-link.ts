// @ts-expect-error the missing export is the point of this module
import { missing } from "./plain.js";

export const badLink = missing;
