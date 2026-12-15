// Maps a point recorded in one field_calibration row's coordinate space
// (e.g. field-2d.png's own 0-100 image-percentage space, which is what
// every at_bats.field_x/field_y has ever been recorded against -- see
// field-diagram.tsx's own comment) into a DIFFERENT field_calibration
// row's space (e.g. field-3d.png, a different photo/rendering of the
// same physical field, with the same 7 landmarks sitting at different
// pixel positions). Both calibration rows already record where the same
// 7 real-world landmarks (home plate, 3 bases, 3 outfield wall points)
// sit in their own image -- this is exactly the point-correspondence
// data a homography needs, so no new calibration step or schema change
// is required to compute one.
//
// A full projective homography (8 degrees of freedom), not a 6-DOF
// affine fit, is used deliberately: an affine map always preserves
// parallel lines, but two different camera angles/renderings of the same
// field generally do NOT relate by a parallel-preserving transform (the
// foul lines converge differently, outfield depth compresses
// differently). With 7 correspondences (more than the 4 a homography
// needs), the system is solved by least squares via the normal
// equations -- no matrix library required, just Gaussian elimination
// over an 8x8 system.

export interface Point {
  x: number;
  y: number;
}

// 3x3 homography matrix, stored row-major with h[8] always normalized to 1.
export type Homography = number[];

// Solves the square linear system A x = b via Gaussian elimination with
// partial pivoting. Returns null if A is (numerically) singular -- which
// would only happen here if the 7 calibration landmarks were degenerate
// (e.g. collinear), never a real baseball field.
function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivotRow][col])) pivotRow = r;
    }
    if (Math.abs(M[pivotRow][col]) < 1e-10) return null;
    [M[col], M[pivotRow]] = [M[pivotRow], M[col]];

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col] / M[col][col];
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }

  return M.map((row, i) => row[n] / row[i]);
}

// Direct Linear Transform: for each correspondence (x,y) -> (x',y'), with
// h33 fixed to 1 (projective matrices are only defined up to scale), two
// rows are linear in the remaining 8 unknowns:
//   h11*x + h12*y + h13 - h31*x*x' - h32*y*x' = x'
//   h21*x + h22*y + h23 - h31*x*y' - h32*y*y' = y'
// With more than 4 correspondences this is over-determined, so it's
// solved as a least-squares problem: minimize |Ah - b|^2, i.e. solve the
// normal equations (A^T A) h = A^T b.
export function fitHomography(from: Point[], to: Point[]): Homography | null {
  if (from.length !== to.length || from.length < 4) return null;

  const rows: number[][] = [];
  const rhs: number[] = [];
  for (let i = 0; i < from.length; i++) {
    const { x, y } = from[i];
    const { x: xp, y: yp } = to[i];
    rows.push([x, y, 1, 0, 0, 0, -x * xp, -y * xp]);
    rhs.push(xp);
    rows.push([0, 0, 0, x, y, 1, -x * yp, -y * yp]);
    rhs.push(yp);
  }

  const n = 8;
  const AtA: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  const Atb: number[] = Array(n).fill(0);
  for (let i = 0; i < rows.length; i++) {
    for (let r = 0; r < n; r++) {
      Atb[r] += rows[i][r] * rhs[i];
      for (let c = 0; c < n; c++) AtA[r][c] += rows[i][r] * rows[i][c];
    }
  }

  const h = solveLinearSystem(AtA, Atb);
  if (!h) return null;
  return [...h, 1];
}

export function applyHomography(p: Point, h: Homography): Point {
  const denom = h[6] * p.x + h[7] * p.y + h[8];
  if (Math.abs(denom) < 1e-10) return p; // degenerate -- return input unchanged rather than dividing by ~0
  return {
    x: (h[0] * p.x + h[1] * p.y + h[2]) / denom,
    y: (h[3] * p.x + h[4] * p.y + h[5]) / denom,
  };
}
