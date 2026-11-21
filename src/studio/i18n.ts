// The Studio's words. Kata is English-only; translation can come later as its own layer.

/** Speech recognition locale: English as spoken in Malaysia, where Kata's users are. */
export const SPEECH_LANG = "en-MY";

export const EXAMPLES: string[] = [
  "Run production.",
  "Throw a box like a baseball.",
  "Juggle the red box.",
  "Build a tower on pallet A.",
  "Launch them into the air!",
  "Stack the red boxes on pallet A, three high.",
  "Tend the CNC: machine all the billets.",
  "Sort the boxes by colour.",
  "Reject the damaged boxes.",
  "Can you lift the crate?",
  "Boss, move everything to pallet B, slowly can?",
  "How many boxes are on the conveyor?",
  "Undo that.",
];

/** Examples for the UR3e bench: only what makes sense there. */
export const BENCH_EXAMPLES: string[] = [
  "Tend the CNC: machine all the billets.",
  "Machine one billet.",
  "Put a billet in the reject bin.",
  "How many billets are on the parts tray?",
  "Undo that.",
];

export const UI: Record<string, string> = {
  demoBanner: "Demo · Try Kata on our demo cell. Sign in to program your own cells.",
  demoSignIn: "Sign in",
  noPlanner: "The AI planner isn't available here, so I can't plan anything yet. You can still look around the cell.",
  demoNoPlanner: "The demo's AI planner isn't available right now. Sign in to program your own cells, or try again later.",
  placeholder: "Tell the robot what to do…",
  thinking: "Planning…",
  greeting:
    "This is a live cell: a conveyor of boxes (one fragile, one flagged as damaged by the camera), two pallets with a 14 kg crate on B, a reject bin, and a CNC machine with a table of raw billets. Tell the arm what to do, ask it about the cell, or tap an example.",
  ready: "Simulation finished. Review it, then approve to export the program.",
  watchToApprove: "Watch the full run to approve it.",
  exported: "Program exported. Load it on the teach pendant and dry-run it at reduced speed first.",
  blocked: "I didn't run this plan.",
  reset: "Cell reset. Boxes are back on the conveyor and the billets are raw again.",
  benchGreeting:
    "This is a live bench cell: a UR3e on a riser, four raw billets on the parts tray, a CNC machine, a finished tray and a reject bin. Tell the arm what to do, ask it about the cell, or tap an example.",
  benchReset: "Cell reset. The billets are back on the parts tray, raw.",
  listening: "Listening…",
  micError: "I couldn't hear that. Check the microphone permission and try again.",
  fragileSlow: "The simulation slowed the arm to 250 mm/s while it carried the fragile box.",
  speedCapped: "This cell is collaborative, so the arm is capped at 250 mm/s.",
  cellUpdated: "Cell updated:",
  notDone: "Part of that I couldn't do:",
  cellUndone: "Done. The cell is back as it was before that change.",
  customReset: "Cell reset to its starting layout.",
  rerouted: "The straight way across would have hit something, so I took the arm round it.",
  blendDropped: "A rounded corner wasn't clear of the cell, so the arm stops there instead.",
  endsHolding: "The program ends with the part still in the gripper.",
  contactCheck: "This program touches, pushes, presses or screws. The simulator models the contact; on the arm, the force sensor stops it if contact isn't where it should be. Watch the first run closely.",
  forceCapped: "A force or torque was more than this arm's sensor allows, so it was lowered to the most it can measure.",
  freedriveEnd: "The program ends in freedrive: the arm stays where it is guided to, so the next program starts by moving home from there.",
  loopExact: "This loop comes back to exactly where it started, so the exported program is a real loop that runs until stopped. I checked every move of it ({n} passes).",
  loopPasses: "This loop never comes back to where it started, so the export covers the {n} passes I simulated, not an endless loop.",
  loopRouted: "The exported program is a real loop: it reads the cell's inputs to decide where each part goes and counts what is on each station. I checked every place it can make, with the other stations full.",
  loopNeedsInputs: "On a real arm this loop needs an input for each kind of part it tells apart. Say, for example, “add an input called part_damaged that means damaged”, and it will export as an endless loop. For now the export covers the {n} passes I simulated.",
  productionStart: "Production running. New boxes arrive on the conveyor, the camera checks each one, and I route it: red and yellow to pallet A, blue and green to pallet B, damaged ones to the bin. Say “stop” when you're done. Try adding a person to the cell.",
  stopping: "Stopping after this cycle.",
  productionStop: "Stopped: {done} placed, {rejected} rejected, {pallets} swaps, about {rate} parts an hour.",
  swap: "{pallet} is full. It goes out on the forklift and an empty pallet takes its place.",
  binEmptied: "Reject bin full, emptied.",
  playground: "Playground run finished. Stunts like this are simulation only, so there's nothing to export. Press Reset cell to tidy up.",
  busy: "The program is still running. Say “stop” first, then give me the next job.",
};
