import { fromP } from "./uncovered-p.js";

export function fromO() {
    return `o:${fromP()}`;
}
