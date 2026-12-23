import * as NodeCrypto from "node:crypto";

/** Leaves out the letters and digits that people mistake for each other. */
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
/** 60 bits, so nobody finds one by trying. */
const LENGTH = 12;

export const newConnectCode = (): string =>
  Array.from({ length: LENGTH }, () => ALPHABET[NodeCrypto.randomInt(ALPHABET.length)]).join("");

/** The code behind what someone typed, with or without the dashes and capitals. */
export const typedConnectCode = (typed: string): string =>
  typed.toUpperCase().replaceAll(/[^0-9A-Z]/g, "");
