import { Derived } from "./derived.js";

export class Base {
    static derived() {
        return new Derived();
    }
}
