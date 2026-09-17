# Methods and model assumptions

## Coordinates and reference motion

Positions, velocities, and accelerations use a fixed right-handed Cartesian world frame with positive z up. Units are metres, seconds, m/s, and m/s². All times are elapsed from the trajectory epoch. Speed and acceleration limits are Euclidean vector magnitudes. Reference accelerations are net Cartesian accelerations with gravity already compensated.

The original `planner::plan` uses a straight-line triangular or trapezoidal speed profile with piecewise constant acceleration. The advanced reference replaces each moving leg with a quintic time scaling. For endpoints $p_0,p_1$, interval length $T$ and normalized time $r\in[0,1]$, it uses $p=p_0+(p_1-p_0)s(r)$, where $s(r)=10r^3-15r^4+6r^5$. Velocity and acceleration vanish at both ends, so the composed reference is continuous through its second derivative. Jerk can change across a join. Coincident points collapse to one stop, and an entirely stationary reference has duration zero. See Figure 9.4 and §9.2.2.1. [Lynch and Park, *Modern Robotics*](https://hades.mech.northwestern.edu/images/b/b2/MR-2up.pdf)

The derivatives $s'(r)=30r^2(1-r)^2$ and $s''(r)=60r(1-r)(1-2r)$ give normalized peak magnitudes $15/8$ and $10/\sqrt{3}$. For leg length $L$, speed and net acceleration are bounded by $(15/8)L/T$ and $(10/\sqrt{3})L/T^2$. Timing uses both inequalities and leaves floating-point headroom. Componentwise interpolation evaluates endpoints exactly. The planner adjusts represented switch times and rounds subnormal peak bounds conservatively. The planner exposes both references through a shared `Reference` interface that exposes duration and position, velocity, and acceleration at a requested time.

## Static airspace and route search

The world contains an inclusive airspace box for the center and finite, closed, axis-aligned building boxes. Height maps convert positive row-major heights into occupied columns starting at the world floor. Zero-height cells are empty. Clearance expands every building face by the requested distance with outward rounding. This expansion encloses the Euclidean clearance region and may exclude additional space near corners. A segment is checked by intersecting its parameter range $[0,1]$ with the intervals for each axis slab. Contact with a building face, edge or corner counts as blocked. [Pharr, Jakob and Humphreys, *Physically Based Rendering*, §3.1](https://pbr-book.org/3ed-2018/Shapes/Basic_Shape_Interface)

The planner tries the direct leg and returns it immediately when feasible at the no-wind timing bound. Otherwise A* searches a grid of cell centers with 26-neighbor adjacency. The start joins visible centers in its cell and neighboring cells. Each expanded center can join the goal directly when the edge is clear and feasible. Edge cost is the modeled rest-to-rest travel time. The heuristic divides straight-line distance by the ground speed cap, which lower-bounds remaining time even when wind lengthens edges. Grid resolution and endpoint connections determine the graph available to search. Invalid endpoints, an exhausted graph, and exceeded resource budgets have distinct errors. [Hart, Nilsson and Raphael, *A Formal Basis for the Heuristic Determination of Minimum Cost Paths*](https://ai.stanford.edu/~nilsson/OnlinePubs-Nils/PublishedPapers/astar.pdf)

Because $s'(r)\ge 0$, a quintic leg traverses the collision-checked segment without cutting corners. This continuous check applies to the reference center for the stated static geometry. A vehicle tracking the reference could depart from that centerline. Tracking is outside the current scope, so the clearance guarantee is a property of the reference only.

## Wind and nominal feasibility

The mean wind is affine in altitude, $w(z)=w_0+S(z-z_0)$, with shear $S$ in inverse seconds. It drives the acceleration $a_{\mathrm{drag}}=k(w-v)$ with $k$ in inverse seconds and ground velocity $v$. A separate deterministic periodic acceleration disturbance has declared Euclidean bound $D$ and period in seconds.

For one straight leg with unit direction $d$ and peak ground speed $V_p$, relative velocity has the form $\sigma d-w(z)$, where $0\le\sigma\le V_p$ and altitude lies between the endpoint altitudes. The norm is convex in $(\sigma,z)$. Evaluating the four corners of this rectangle therefore bounds the peak mean-wind airspeed $V_{\mathrm{air},b}$. By the triangle inequality, peak reference acceleration plus $k V_{\mathrm{air},b}$ bounds the nominal acceleration command needed to cancel mean drag and execute the leg. The planner lengthens edges until the bounds fit the requested mean command cap and optional airspeed cap. It reports these bounds alongside the geometric limits. This is a conservative reference-level test. Gusts, feedback commands, and differences between a tracked path and the reference can change actual airspeed and command demand.

## Deferred: tracking and vehicle dynamics

Point-mass MPC, the sampled tube controller and the rigid-body quadrotor model, with their equations and references, are preserved with their code on the `archive/simulator-mpc` branch. The current workspace ends at the planned reference. The planner leaves a fixed allocation of the vehicle speed and acceleration caps unused as headroom for a future tracker, but makes no claim about how well any vehicle follows the reference.
