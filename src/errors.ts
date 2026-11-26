/**
 * メッセージをそのまま MCP クライアントや CLI の利用者に見せてよいエラー。
 * 秘密情報(トークン・シークレット・鍵)を message に含めてはいけない。
 */
export class UserFacingError extends Error {
  override name = "UserFacingError";
}

/** 復号に失敗した(鍵違い・改ざん・AAD不一致)。原因の詳細は意図的に出さない */
export class DecryptionError extends UserFacingError {
  override name = "DecryptionError";
  constructor() {
    super("Failed to decrypt stored data. The encryption key may be wrong, or the store file was modified.");
  }
}
