import { fromQ } from "./nested/parent-q.js";

export function fromR() {
    return `r:${typeof fromQ}`;
}
