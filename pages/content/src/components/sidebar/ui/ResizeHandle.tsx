import type React from 'react';
import { useState, useRef, useEffect } from 'react';
import { cn } from '@src/lib/utils';

interface ResizeHandleProps {
  onResize: (width: number) => void;
  minWidth?: number;
  maxWidth?: number;
  className?: string;
  defaultWidth?: number;
}

const ResizeHandle: React.FC<ResizeHandleProps> = ({
  onResize,
  minWidth = 280,
  maxWidth = 500,
  className,
  defaultWidth = 320,
}) => {
  const [isDragging, setIsDragging] = useState(false);
  const handleRef = useRef<HTMLDivElement>(null);
  const startXRef = useRef<number>(0);
  const startWidthRef = useRef<number>(defaultWidth);
  const currentWidthRef = useRef<number>(defaultWidth);
  const rafRef = useRef<number | null>(null);

  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    // Get the current sidebar width from the parent element's style
    const sidebarEl = handleRef.current?.parentElement;
    const currentWidth = sidebarEl ? parseInt(getComputedStyle(sidebarEl).width, 10) : defaultWidth;

    startXRef.current = e.clientX;
    startWidthRef.current = currentWidth;
    currentWidthRef.current = currentWidth;

    setIsDragging(true);
    document.body.style.cursor = 'ew-resize';
    document.body.style.userSelect = 'none';
  };

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDragging) return;

      // Cancel any pending animation frame
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }

      // Use requestAnimationFrame for smoother updates
      rafRef.current = requestAnimationFrame(() => {
        const deltaX = startXRef.current - e.clientX;
        const newWidth = Math.max(minWidth, Math.min(maxWidth, startWidthRef.current + deltaX));

        // Only update if the width has changed by at least 1px
        if (Math.abs(newWidth - currentWidthRef.current) >= 1) {
          currentWidthRef.current = newWidth;

          // Apply width directly to the parent element for smoother resizing
          const sidebarEl = handleRef.current?.parentElement;
          if (sidebarEl) {
            sidebarEl.style.width = `${newWidth}px`;
            sidebarEl.style.transition = 'none'; // Disable transition during drag
          }

          // Call onResize callback
          onResize(newWidth);
        }
      });
    };

    const handleMouseUp = () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }

      setIsDragging(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';

      // Re-enable transitions after drag ends
      const sidebarEl = handleRef.current?.parentElement;
      if (sidebarEl) {
        sidebarEl.style.transition = '';
      }
    };

    if (isDragging) {
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDragging, minWidth, maxWidth, onResize]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const sidebarEl = handleRef.current?.parentElement;
    const currentWidth = sidebarEl ? parseInt(getComputedStyle(sidebarEl).width, 10) : defaultWidth;
    const delta = e.key === 'ArrowLeft' ? 16 : -16;
    const newWidth = Math.max(minWidth, Math.min(maxWidth, currentWidth + delta));
    currentWidthRef.current = newWidth;
    if (sidebarEl) sidebarEl.style.width = `${newWidth}px`;
    onResize(newWidth);
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- ARIA window splitter (role=separator) supports pointer and keyboard resize
    <div
      ref={handleRef}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- ARIA window splitter (role=separator) supports keyboard resize
      tabIndex={0}
      className={cn('absolute -left-1.5 top-0 bottom-0 w-3 cursor-ew-resize group bg-transparent', className)}
      onMouseDown={handleMouseDown}
      onKeyDown={handleKeyDown}>
      <div
        className={cn(
          'pointer-events-none absolute left-1/2 -translate-x-1/2 top-0 bottom-0 w-0.5 transition-colors duration-150',
          isDragging ? 'bg-primary' : 'bg-transparent group-hover:bg-primary/50',
        )}
      />
      <div
        className={cn(
          'pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 h-10 w-0.5 rounded-full bg-primary transition-opacity duration-150',
          isDragging ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
        )}
      />
    </div>
  );
};

export default ResizeHandle;
