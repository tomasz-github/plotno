/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState } from 'react';
import { generateRoomCode, sanitizeRoomCode } from '../shared/types';
import { DesktopHostView } from './components/DesktopHostView';
import { MobileControllerView } from './components/MobileControllerView';

type AppView = 'host' | 'mobile';

function parseLocationState(): { view: AppView; roomId: string } {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  const rawRoom = params.get('room');
  const roleParam = params.get('role');
  const isJoinRoute = path.startsWith('/join') || path.startsWith('/m') || roleParam === 'mobile';

  const roomId = rawRoom ? sanitizeRoomCode(rawRoom) : '';
  return {
    view: isJoinRoute ? 'mobile' : 'host',
    roomId,
  };
}

export default function App() {
  const [route, setRoute] = useState<{ view: AppView; roomId: string }>(() => {
    const parsed = parseLocationState();
    if (!parsed.roomId) {
      const fresh = generateRoomCode(4);
      const nextUrl = `${parsed.view === 'mobile' ? '/join' : '/'}?room=${fresh}`;
      window.history.replaceState({}, '', nextUrl);
      return { view: parsed.view, roomId: fresh };
    }
    return parsed;
  });

  useEffect(() => {
    const handlePopState = () => {
      const parsed = parseLocationState();
      if (parsed.roomId) {
        setRoute(parsed);
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const navigateTo = useCallback((view: AppView, roomId: string) => {
    const nextUrl = `${view === 'mobile' ? '/join' : '/'}?room=${encodeURIComponent(roomId)}`;
    window.history.pushState({}, '', nextUrl);
    setRoute({ view, roomId });
  }, []);

  const handleNewRoom = useCallback(() => {
    const fresh = generateRoomCode(4);
    navigateTo('host', fresh);
  }, [navigateTo]);

  if (route.view === 'mobile') {
    return (
      <MobileControllerView
        roomId={route.roomId}
        onBackToHost={() => navigateTo('host', route.roomId)}
      />
    );
  }

  return (
    <DesktopHostView
      roomId={route.roomId}
      onOpenMobilePreview={() => navigateTo('mobile', route.roomId)}
      onNewRoom={handleNewRoom}
    />
  );
}
