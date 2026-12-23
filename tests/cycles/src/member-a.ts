import { MemberB } from "./member-b.js";

export class MemberA {
    MemberB() {
        return 1;
    }
}

export type Unused = MemberB;
