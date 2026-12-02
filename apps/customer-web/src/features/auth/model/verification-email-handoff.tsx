'use client';

import { createContext, useContext, useRef, type ReactNode, type RefObject } from 'react';

const VerificationEmailHandoffContext = createContext<RefObject<string> | null>(null);

export function VerificationEmailHandoffProvider({ children }: { children: ReactNode }) {
  const email = useRef('');

  return (
    <VerificationEmailHandoffContext.Provider value={email}>
      {children}
    </VerificationEmailHandoffContext.Provider>
  );
}

export function useVerificationEmailHandoff() {
  return useContext(VerificationEmailHandoffContext);
}
