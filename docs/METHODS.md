# Methods and model assumptions

## Coordinates and reference motion

Positions, velocities, and accelerations use a fixed right-handed Cartesian world frame with positive z up. Units are metres, seconds, m/s, and m/s². All times are elapsed from the trajectory epoch. Speed and acceleration limits are Euclidean vector magnitudes. The point-mass commands represent Cartesian acceleration with gravity already compensated. The rigid-body model explicitly adds gravity.

The original `planner::plan` uses a straight-line triangular or trapezoidal speed profile with piecewise constant acceleration. The advanced reference replaces each moving leg with a quintic time scaling. For endpoints $p_0,p_1$, interval length $T$ and normalized time $r\in[0,1]$, it uses $p=p_0+(p_1-p_0)s(r)$, where $s(r)=10r^3-15r^4+6r^5$. Velocity and acceleration vanish at both ends, so the composed reference is continuous through its second derivative. Jerk can change across a join. Coincident points collapse to one stop, and an entirely stationary reference has duration zero. See Figure 9.4 and §9.2.2.1. [Lynch and Park, *Modern Robotics*](https://hades.mech.northwestern.edu/images/b/b2/MR-2up.pdf)

The derivatives $s'(r)=30r^2(1-r)^2$ and $s''(r)=60r(1-r)(1-2r)$ give normalized peak magnitudes $15/8$ and $10/\sqrt{3}$. For leg length $L$, speed and net acceleration are bounded by $(15/8)L/T$ and $(10/\sqrt{3})L/T^2$. Timing uses both inequalities and leaves floating-point headroom. Componentwise interpolation evaluates endpoints exactly. The planner adjusts represented switch times and rounds subnormal peak bounds conservatively. The simulator and planner share a `Reference` interface that exposes duration and position, velocity, and acceleration at a requested time.

## Static airspace and route search

The world contains an inclusive airspace box for the center and finite, closed, axis-aligned building boxes. Height maps convert positive row-major heights into occupied columns starting at the world floor. Zero-height cells are empty. Clearance expands every building face by the requested distance with outward rounding. This expansion encloses the Euclidean clearance region and may exclude additional space near corners. A segment is checked by intersecting its parameter range $[0,1]$ with the intervals for each axis slab. Contact with a building face, edge or corner counts as blocked. [Pharr, Jakob and Humphreys, *Physically Based Rendering*, §3.1](https://pbr-book.org/3ed-2018/Shapes/Basic_Shape_Interface)

The planner tries the direct leg and returns it immediately when feasible at the no-wind timing bound. Otherwise A* searches a grid of cell centers with 26-neighbor adjacency. The start joins visible centers in its cell and neighboring cells. Each expanded center can join the goal directly when the edge is clear and feasible. Edge cost is the modeled rest-to-rest travel time. The heuristic divides straight-line distance by the ground speed cap, which lower-bounds remaining time even when wind lengthens edges. Grid resolution and endpoint connections determine the graph available to search. Invalid endpoints, an exhausted graph, and exceeded resource budgets have distinct errors. [Hart, Nilsson and Raphael, *A Formal Basis for the Heuristic Determination of Minimum Cost Paths*](https://ai.stanford.edu/~nilsson/OnlinePubs-Nils/PublishedPapers/astar.pdf)

Because $s'(r)\ge 0$, a quintic leg traverses the collision-checked segment without cutting corners. This continuous check applies to the reference center for the stated static geometry. Tracking can depart from that centerline. The app checks straight chords between recorded tracking states against the same airspace and clearance boxes. A chord count describes the recorded polyline. The intervening point-mass states follow quadratic position curves, and the rigid body follows numerical integration substeps. The MPC optimization includes speed and command constraints, with buildings handled by reference planning and post-run chord checks.

## Wind and nominal feasibility

The mean wind is affine in altitude, $w(z)=w_0+S(z-z_0)$, with shear $S$ in inverse seconds. It drives the acceleration $a_{\mathrm{drag}}=k(w-v)$ with $k$ in inverse seconds and ground velocity $v$. A separate deterministic periodic acceleration disturbance has declared Euclidean bound $D$ and period in seconds.

For one straight leg with unit direction $d$ and peak ground speed $V_p$, relative velocity has the form $\sigma d-w(z)$, where $0\le\sigma\le V_p$ and altitude lies between the endpoint altitudes. The norm is convex in $(\sigma,z)$. Evaluating the four corners of this rectangle therefore bounds the peak mean-wind airspeed $V_{\mathrm{air},b}$. By the triangle inequality, peak reference acceleration plus $k V_{\mathrm{air},b}$ bounds the nominal acceleration command needed to cancel mean drag and execute the leg. The planner lengthens edges until the bounds fit the requested mean command cap and optional airspeed cap. It reports these bounds alongside the geometric limits. This is a conservative reference-level test. Gusts, feedback commands, and differences between the tracked path and the reference can change actual airspeed and command demand.

## Point-mass MPC

For uniform interval $h$ and a held input $u_k$, the prediction is $p_{k+1}=p_k+hv_k+\tfrac12 h^2u_k$ and $v_{k+1}=v_k+hu_k$. The controller adjusts the requested interval downward to cover the simulation with equal intervals and applies one command before replanning. The horizon cost sums position and velocity errors at predicted nodes and acceleration error relative to the reference at interval starts. The last predicted position and velocity costs receive a multiplier. Acceleration and predicted endpoint speed are constrained by Euclidean balls. Within a held-input interval, the velocity is affine, so its norm is bounded by the larger endpoint norm.

The solver eliminates position and velocity variables in the quadratic and uses the alternating direction method of multipliers (ADMM) to split the command and speed balls. It reuses a Cholesky factor across coordinates and control updates and shifts the previous solution for the next initialization. The resulting sequence goes through forward feasibility recovery and verification. `Converged` requires primal and dual residuals and the largest recovery correction to meet the tolerance. `IterationLimit` means a feasible sequence was recovered with at least one of those quantities above tolerance. An inability to recover a feasible sequence is a typed error. Residuals, correction, objective, and predicted peaks are logged per update. [Boyd et al., *Distributed Optimization and Statistical Learning via ADMM*](https://stanford.edu/~boyd/papers/admm_distr_stats.html)

Nominal mode replans from the measured state with disturbance-free predictions. The simulated plant holds the wind acceleration computed at the interval start. Under wind the nominal controller can exceed the plant speed cap, which the run counts at recorded endpoints. A subsequent update can fail if the next endpoint cannot be brought into the speed ball. Both controllers are finite-horizon trackers with a terminal cost. Their implementation omits a terminal invariant set and makes no general closed-loop stability claim.

### Sampled tube bounds

Tube mode propagates an independent nominal center initialized at the measured state. It cancels modeled mean drag at the measured state and adds feedback on the plant-minus-nominal error $e=(e_p,e_v)$. On each axis the held residual gust $d_k$ enters through $B=[h^2/2,h]^\top$. The ancillary gain $K=[-1/h^2,-3/(2h)]$ gives

$$
e_{k+1}=F e_k+B d_k, \qquad
F=\begin{bmatrix}1/2 & h/4\\-1/h & -1/2\end{bmatrix}, \qquad F^2=0.
$$

With $e_0=0$, the sampled error depends on at most the last two gusts, through $B d_{k-1}+FB d_{k-2}$. The coefficients of $FB$ are $[h^2/2,-h]^\top$. Applying Euclidean bounds for $\lVert d_k\rVert\le D$ gives $\lVert e_p\rVert\le h^2D$ and $\lVert e_v\rVert\le 2hD$. Since $KB=-2$ and $KFB=1$, feedback needs at most $3D$ m/s². The nominal speed cap is tightened by $2hD$. Acceleration is tightened by $3D$ plus a mean-drag reserve $k(\lVert w(z_{\mathrm{init}})\rVert+\lVert S\rVert T_{\mathrm{run}}V+V)$, using the plant speed cap $V$ to bound altitude drift from the initial state. This use of an independently propagated center and tightened constraints follows the general tube-control approach. The error dynamics and reserves above are specific to this model. [Raković and Mayne, *A Simple Tube Controller for Efficient Robust Model Predictive Control*](https://skoge.folk.ntnu.no/prost/proceedings/ifac2005/Fullpapers/02981.pdf)

The bounds require equal held-control intervals, exact measured state and mean-drag cancellation, and residual gusts within $D$. Execution checks the sampled tube radii, physical speed, and command limits with floating-point allowances. A nonpositive tightened limit, an initial speed above its tightened limit, or an execution bound violation yields an error. The position tube is measured at endpoints around the MPC nominal center. Reference-tracking error, intersample obstacle clearance, vehicle attitude and actuator lag sit outside this argument.

## Rigid-body quadrotor

The free-space vehicle model uses world position $p$, world velocity $v$, a unit scalar-first body-to-world quaternion $q$, body angular rate $\omega$, and four realized rotor thrusts $f_i$ in newtons. Each rotor acts along body +z. Diagonal inertia $J$ and body angular damping $C$ give Euler's equation. With rotation $R(q)$, $\mathbf e_3=[0,0,1]^\top$, mass $m$, and gravity $g=9.80665\,\mathrm{m/s^2}$, the equations are

$$
\dot p=v,\quad \dot v=R(q)\mathbf e_3\,\frac{\sum_i f_i}{m}-g\mathbf e_3+a_{\mathrm{drag}}+d(t),\quad
J\dot\omega=\tau-\omega\times(J\omega)-C\omega,\quad
\dot q=\tfrac12 q\otimes(0,\omega).
$$

The mixer uses the thrust moment from the X-frame lever arms and alternates the sign of the yaw reaction torque. Each target is clipped to the rotor thrust interval. Actual thrust approaches that target with a first-order lag. The numerical step uses the exact held-target thrust response, explicit midpoint evaluation of translational and rotational acceleration, and quaternion exponential updates. The controller refreshes at each substep. Outer position and velocity feedback add reference acceleration and gravity compensation to form a desired thrust direction. A fixed heading and body-frame rotation feedback give the attitude request. This implementation adapts the rotation geometry to its own frame convention and uses illustrative gains with perfect state feedback and without desired angular-rate feedforward. [Lee, Leok and McClamroch, *Geometric Tracking Control of a Quadrotor UAV on SE(3)*](https://mathweb.ucsd.edu/~mleok/pdf/LeLeMc2010_quadrotor.pdf)

| Parameter | Default |
| --- | ---: |
| Loaded mass | 1.5 kg |
| Body moments of inertia | 0.026, 0.026, 0.045 kg·m² |
| Center-to-rotor radius | 0.24 m |
| Maximum rotor thrust | 8 N / rotor |
| Yaw moment per unit thrust | 0.015 m |
| Motor time constant | 0.035 s |
| Body angular damping | 0.009, 0.009, 0.015 N·m·s/rad |
| Maximum numerical substep | 0.005 s |

The radius corresponds to a 480 mm opposite-motor wheelbase, the size of the example S500 V2 frame. Mass, inertia, damping, motor response, thrust cap, and gains are illustrative simulation inputs. The vehicle model enforces its modeled rotor limits. App-level point-mass speed and acceleration bounds are comparison thresholds in the vehicle run. The simulator models free space and omits body-to-obstacle contact, ground effect, estimator dynamics, and identification from measured flight data. [Holybro S500 V2 kit specifications](https://holybro.com/products/s500-v2-kit)
