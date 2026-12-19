declare module "blakejs" {
  interface Blake2bState {
    b: Uint8Array | number[];
  }
  const blake: {
    blake2bInit(outlen: number, key?: Uint8Array | false): Blake2bState;
    blake2bUpdate(ctx: Blake2bState, input: Uint8Array): void;
    blake2bFinal(ctx: Blake2bState): Uint8Array;
  };
  export default blake;
}
