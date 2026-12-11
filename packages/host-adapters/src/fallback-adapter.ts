import type { HostAdapter } from './types';

export class FallbackAdapter implements HostAdapter {
  readonly hostId = 'fallback' as const;
  getActiveTurnId(){return null;}
  getAllMountedTurnIds():string[]{return [];}
  isTurnStreaming(){return false;}
  getTurnRawText(){return '';}
  mountCardAnchor(){return null;}
  async insertResultText(){return false;}
  async attachFile(){return false;}
  composerContainsMarker(){return false;}
  isSendButtonEnabled(){return false;}
  async clickSendButton(){return false;}
  onUserComposerEdit(){return ()=>{};}
}
