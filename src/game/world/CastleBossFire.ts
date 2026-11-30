import type Phaser from 'phaser';
import type { Point } from '../../network/types';
import { CASTLE_BOUNDS } from '../config/castleConfig';
import type { CastleBossWindow } from '../quest/castleBoss';

const COLUMNS = 10;
const ROWS = 7;
const { minX, maxX, minY, maxY } = CASTLE_BOUNDS;
const CELL_WIDTH = (maxX - minX) / COLUMNS;
const CELL_HEIGHT = (maxY - minY) / ROWS;

interface ArenaCell extends Point {
  burning: boolean;
}

export function castleFireCells(round: number): ArenaCell[] {
  // The shared round number yields the same layout in every client. Each row
  // alternates danger and refuge, with several rows shifting on every wave.
  const shiftedRows = (round * 45) & ((1 << ROWS) - 1);
  return Array.from({ length: COLUMNS * ROWS }, (_, index) => {
    const column = index % COLUMNS;
    const row = Math.floor(index / COLUMNS);
    const shift = (shiftedRows >> row) & 1;
    return { x: minX + column * CELL_WIDTH, y: minY + row * CELL_HEIGHT, burning: (column + row + shift) % 2 === 0 };
  });
}

export function castleBossFireHits(cells: readonly ArenaCell[], { x, y }: Point, radius: number): boolean {
  return cells.some((cell) => {
    if (!cell.burning) return false;
    const dx = x - Math.max(cell.x, Math.min(x, cell.x + CELL_WIDTH));
    const dy = y - Math.max(cell.y, Math.min(y, cell.y + CELL_HEIGHT));
    return dx * dx + dy * dy < radius * radius;
  });
}

export function buildCastleBossFire(scene: Phaser.Scene) {
  const floor = scene.add.graphics().setDepth(0).setVisible(false);
  const flames = scene.add.graphics().setDepth(2).setVisible(false);
  let cells: ArenaCell[] = [];
  let round = -1;
  let phase: 'warning' | 'fire' | undefined;

  function draw(burning: boolean): void {
    floor.clear();
    flames.clear();
    for (const { x, y, burning: danger } of cells) {
      const cx = x + CELL_WIDTH / 2;
      const cy = y + CELL_HEIGHT / 2;
      if (danger) {
        floor.fillStyle(burning ? 0xbd3424 : 0x9e321f, burning ? 0.93 : 0.66)
          .fillRect(x, y, CELL_WIDTH, CELL_HEIGHT);
        floor.lineStyle(3, burning ? 0xffc66d : 0xed8e55, 0.94)
          .strokeRect(x + 2, y + 2, CELL_WIDTH - 4, CELL_HEIGHT - 4);
        if (burning) {
          flames.fillStyle(0xff792e, 0.86).fillEllipse(cx, cy + 11, 82, 42)
            .fillTriangle(cx - 37, cy + 18, cx - 26, cy - 25, cx - 6, cy + 22)
            .fillTriangle(cx - 19, cy + 21, cx + 7, cy - 37, cx + 23, cy + 22)
            .fillTriangle(cx + 6, cy + 21, cx + 32, cy - 21, cx + 39, cy + 22);
          flames.fillStyle(0xffcf66, 0.92).fillEllipse(cx, cy + 15, 60, 23)
            .fillTriangle(cx - 18, cy + 16, cx - 8, cy - 11, cx + 4, cy + 16)
            .fillTriangle(cx - 3, cy + 16, cx + 15, cy - 16, cx + 20, cy + 16);
        } else {
          floor.lineStyle(3, 0xffc08c, 0.9);
          for (const offset of [-8, 7]) {
            floor.lineBetween(cx - 13, cy + offset + 6, cx, cy + offset - 5);
            floor.lineBetween(cx, cy + offset - 5, cx + 13, cy + offset + 6);
          }
        }
      } else {
        floor.fillStyle(0x254b52, 0.62).fillRect(x, y, CELL_WIDTH, CELL_HEIGHT);
        floor.lineStyle(3, 0x94e5dd, 0.86).strokeRect(x + 5, y + 5, CELL_WIDTH - 10, CELL_HEIGHT - 10);
      }
    }
  }

  return {
    update(time: number, window: CastleBossWindow | null): void {
      const upcomingPhase = window?.phase;
      const nextPhase = upcomingPhase === 'fire' || upcomingPhase === 'warning' ? upcomingPhase : undefined;
      const nextRound = nextPhase ? window?.round ?? -1 : -1;
      if (nextPhase !== phase || nextRound !== round) {
        if (nextPhase && nextRound !== round) cells = castleFireCells(nextRound);
        phase = nextPhase;
        round = nextRound;
        floor.setVisible(Boolean(phase));
        flames.setVisible(phase === 'fire');
        if (phase) draw(phase === 'fire');
      }
      if (phase === 'fire') flames.setAlpha(0.84 + 0.15 * Math.sin(time / 92));
    },
    hits(point: Point, radius: number): boolean {
      return phase === 'fire' && castleBossFireHits(cells, point, radius);
    },
  };
}
