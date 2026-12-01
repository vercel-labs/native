// Verso, a collaborative design canvas showing a festival campaign: a poster, a phone screen, a
// type specimen, a palette, a wristband, and a "Passes" frame whose three cards are being resized
// together. React renders the canvas and the panels, the controls come from the UI SDK, and
// stage.ts moves the selection, the guides and the cursors every frame.
//
// The X/Y/W/H fields and the radius slider are plain elements for now: the UI SDK's NumberInput
// and Slider format their values with Intl.NumberFormat, which the macOS runtime doesn't have yet
// (see README.md).

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Avatar, AvatarFallback } from "@ui-sdk/react/avatar";
import { Button } from "@ui-sdk/react/button";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Toggle, ToggleGroup } from "@ui-sdk/react/toggle";
import { Toolbar, ToolbarButton, ToolbarSeparator } from "@ui-sdk/react/toolbar";
import { Tree, TreeGroup, TreeItem, TreeItemLabel } from "@ui-sdk/react/tree";
import { Stage } from "./stage.ts";

function Icon(props: { size: number; children: ReactNode }) {
  return (
    <svg width={props.size} height={props.size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
      {props.children}
    </svg>
  );
}

const frameIcon = (
  <Icon size={13}>
    <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
  </Icon>
);
const cardIcon = (
  <Icon size={13}>
    <rect x="3" y="4" width="10" height="8" rx="2.5" />
  </Icon>
);
const textIcon = (
  <Icon size={13}>
    <path d="M3.5 4h9M8 4v9" />
  </Icon>
);

function Artboard(props: { x: number; y: number; width: number; height: number; name: string; kind: string; selected?: boolean; children?: ReactNode }) {
  return (
    <>
      <div className={props.selected === true ? "abl on" : "abl"} style={{ left: String(props.x) + "px", top: String(props.y) + "px" }}>
        {props.name}
      </div>
      <div className={"ab " + props.kind} style={{ left: String(props.x) + "px", top: String(props.y) + "px", width: String(props.width) + "px", height: String(props.height) + "px" }}>
        {props.children}
      </div>
    </>
  );
}

interface Pass {
  fill: string;
  ink: string;
  number: string;
  first: string;
  second: string;
  disc: string;
  price: string;
}

const PASSES: Pass[] = [
  { fill: "#141414", ink: "#efe9dc", number: "01", first: "Day", second: "pass", disc: "#d99a2b", price: "€38" },
  { fill: "#efe9dc", ink: "#141414", number: "02", first: "Night", second: "pass", disc: "#141414", price: "€46" },
  { fill: "#d99a2b", ink: "#141414", number: "03", first: "Full", second: "weekend", disc: "#efe9dc", price: "€72" },
];

const SWATCHES = [
  { fill: "#141414", ink: "#fff" },
  { fill: "#3a3a38", ink: "#fff" },
  { fill: "#8c8a84", ink: "#fff" },
  { fill: "#d99a2b", ink: "#fff" },
  { fill: "#c9c2b0", ink: "#141414" },
  { fill: "#efe9dc", ink: "#141414" },
];

const HANDLES = [
  [0, 0],
  [50, 0],
  [100, 0],
  [0, 50],
  [100, 50],
  [0, 100],
  [50, 100],
];

function Arrow(props: { fill: string }) {
  return (
    <svg width="18" height="20" viewBox="0 0 18 20">
      <path d="M2 1.5 15.5 9.2 9 10.6 6.2 17.2Z" fill={props.fill} stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

function Mark(props: { x: number; y: number; id?: string }) {
  return <div className="x" id={props.id} style={{ left: String(props.x) + "px", top: String(props.y) + "px" }} />;
}

/** Everything on the canvas: the artboards, the cards, the selection, the guides and the cursors. */
function Canvas() {
  return (
    <div className="canvas">
      <div className="dots" />
      <Artboard x={206} y={90} width={250} height={348} name="Poster · A2" kind="poster">
        <div className="sun" />
        <div className="big">21</div>
        <p style={{ top: "18px" }}>
          <span>Open air</span>
          <span>21.06</span>
        </p>
        <div className="rule" style={{ top: "34px" }} />
        <h3>Solstice</h3>
        <div className="rule" style={{ bottom: "36px" }} />
        <p style={{ bottom: "18px" }}>
          <span>Lisbon · Doca</span>
          <span>Sunrise set</span>
        </p>
      </Artboard>
      <Artboard x={504} y={90} width={170} height={348} name="Tide · Home" kind="phone">
        <div className="hero">
          <small>Ericeira · now</small>
          <h4>
            1.8<span>m</span>
          </h4>
        </div>
        <svg width="170" height="92" viewBox="0 0 170 92">
          <path d="M0 60 C20 40 34 40 52 56 S86 76 104 52 S140 30 170 50 V92 H0Z" fill="#1f5148" />
          <path d="M0 72 C24 56 40 58 60 70 S100 84 120 66 S150 54 170 64 V92 H0Z" fill="#f4f3ef" />
          <path d="M0 60 C20 40 34 40 52 56 S86 76 104 52 S140 30 170 50" fill="none" stroke="#f1efe8" strokeWidth="1.5" />
          <circle cx="104" cy="52" r="4" fill="#fff" />
        </svg>
        <div className="rows">
          <div className="rw">
            <i style={{ background: "#123a33" }} />
            Swell<b>11 s</b>
          </div>
          <div className="rw">
            <i style={{ background: "#8c8a84" }} />
            Wind<b>8 kn NE</b>
          </div>
          <div className="rw">
            <i style={{ background: "#141414" }} />
            High tide<b>14:20</b>
          </div>
        </div>
      </Artboard>
      <Artboard x={22} y={476} width={210} height={292} name="Type · Display" kind="spec">
        <div className="aa">
          A<em>a</em>
        </div>
        <div className="nm">
          <span>Fraunces</span>
          <span>Soft 300–800</span>
        </div>
        <div className="ws">
          <span style={{ fontWeight: 300 }}>Slow light,</span>
          <br />
          <span style={{ fontWeight: 600, fontStyle: "italic" }}>long shadow</span>
          <br />
          <span style={{ fontWeight: 800 }}>Rg Qy &amp; 37</span>
        </div>
      </Artboard>
      <Artboard x={724} y={574} width={176} height={194} name="Palette" kind="pal">
        {SWATCHES.map((swatch) => (
          <i key={swatch.fill} style={{ background: swatch.fill, color: swatch.ink }}>
            {swatch.fill.toUpperCase()}
          </i>
        ))}
      </Artboard>
      <Artboard x={22} y={816} width={210} height={62} name="Wristband" kind="wrist">
        <div className="band">
          <i />
          SOLSTICE · ALL AREAS
        </div>
      </Artboard>
      <div className="note panel" style={{ left: "716px", top: "478px" }}>
        <i>I</i>
        <div>
          <b>Ines</b>
          <span>Bigger, bolder passes</span>
        </div>
      </div>
      <Artboard x={256} y={476} width={444} height={334} name="Passes" kind="frame" selected={true} />

      {PASSES.map((pass, index) => (
        <div key={pass.number} className="tk" id={"card-" + String(index)} style={{ top: "506px", background: pass.fill, color: pass.ink }}>
          <div className="orb" id={"orb-" + String(index)} style={{ background: pass.disc }} />
          <div className="no" id={"no-" + String(index)}>{pass.number}</div>
          <div className="ring" id={"ring-" + String(index)} />
          <div className="nm">
            {pass.first}
            <br />
            {pass.second}
          </div>
          <div className="mt">
            <span>Solstice</span>
            <span>{pass.price}</span>
          </div>
        </div>
      ))}
      {PASSES.map((pass, index) => (
        <div key={pass.number} className="each" id={"each-" + String(index)} style={{ top: "506px" }} />
      ))}
      <div id="ghosts">
        <div className="ghost" id="ghost-0" />
        <div className="ghost" id="ghost-1" />
        <div className="ghost" id="ghost-2" />
      </div>

      <div className="sel" id="sel" style={{ left: "282px", top: "506px" }}>
        {HANDLES.map((at) => (
          <i key={String(at[0]) + "-" + String(at[1])} style={{ left: String(at[0]) + "%", top: String(at[1]) + "%" }} />
        ))}
        <i className="act" id="handle" style={{ left: "100%", top: "100%" }} />
      </div>
      <div className="dim" id="dim">
        <span id="dim-w">320</span>
        <em>×</em>
        <span id="dim-h">214</span>
      </div>

      <div className="guides" id="guide-v">
        <div className="gv" id="guide-v-line" style={{ left: "674px", top: "78px" }} />
        <Mark x={674.5} y={90} />
        <Mark x={674.5} y={438} />
        <Mark x={674.5} y={506} />
        <Mark x={674.5} y={768} id="guide-v-mark" />
        <div className="gl" style={{ left: "674px", top: "462px" }}>Right edge</div>
      </div>
      <div className="guides" id="guide-h">
        <div className="gh" style={{ left: "10px", top: "768px", width: "900px" }} />
        <Mark x={22} y={768.5} />
        <Mark x={232} y={768.5} />
        <Mark x={282} y={768.5} />
        <Mark x={724} y={768.5} />
        <Mark x={900} y={768.5} />
        <div className="gl" style={{ left: "128px", top: "768px" }}>Bottom</div>
      </div>
      <div className="guides" id="gaps">
        <div className="gap" id="gap-left" style={{ left: "232px", width: "50px" }}>
          <b>50</b>
        </div>
        <div className="gap" id="gap-right" style={{ left: "674px", width: "50px" }}>
          <b>50</b>
        </div>
        <div className="gv" style={{ left: "589px", top: "438px", height: "68px" }} />
        <div className="gl" style={{ left: "589px", top: "472px" }}>68</div>
      </div>

      <div className="csel" id="ines-sel" style={{ left: "224px", top: "352px", width: "200px", height: "58px", borderColor: "#1f1f1f" }} />
      <div className="cur" id="ines">
        <Arrow fill="#1f1f1f" />
        <b style={{ background: "#1f1f1f" }}>Ines</b>
      </div>
      <div className="csel" id="kofi-sel" style={{ left: "516px", top: "308px", width: "146px", height: "36px", borderColor: "#77756f", borderRadius: "11px" }} />
      <div className="cur" id="kofi">
        <Arrow fill="#77756f" />
        <b style={{ background: "#77756f" }}>Kofi</b>
      </div>
      <div className="cur" id="pointer">
        <svg width="26" height="26" viewBox="0 0 26 26">
          <g transform="rotate(45 13 13)" stroke="#fff" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" fill="none">
            <path d="M3 13h20M7 9l-4 4 4 4M19 9l4 4-4 4" />
          </g>
          <g transform="rotate(45 13 13)" stroke="#161616" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none">
            <path d="M3 13h20M7 9l-4 4 4 4M19 9l4 4-4 4" />
          </g>
        </svg>
      </div>
    </div>
  );
}

function Layers() {
  return (
    <div className="pn panel" style={{ left: "16px", top: "66px", width: "166px", paddingBottom: "8px" }}>
      <div className="ph">
        <span>Layers</span>
        <b>3 selected</b>
      </div>
      <Tree aria-label="Layers" mode="multiple" defaultValue={["day", "night", "weekend"]} defaultExpanded={["poster", "passes"]}>
        <TreeItem value="poster">
          <TreeItemLabel className="ly">
            {frameIcon}Poster · A2
            <span className="who" style={{ background: "#1f1f1f" }} />
          </TreeItemLabel>
          <TreeGroup>
            <TreeItem value="solstice">
              <TreeItemLabel className="ly">{textIcon}Solstice</TreeItemLabel>
            </TreeItem>
          </TreeGroup>
        </TreeItem>
        <TreeItem value="tide">
          <TreeItemLabel className="ly">
            {frameIcon}Tide · Home
            <span className="who" style={{ background: "#77756f" }} />
          </TreeItemLabel>
        </TreeItem>
        <TreeItem value="passes">
          <TreeItemLabel className="ly">{frameIcon}Passes</TreeItemLabel>
          <TreeGroup>
            <TreeItem value="day">
              <TreeItemLabel className="ly">{cardIcon}Day pass</TreeItemLabel>
            </TreeItem>
            <TreeItem value="night">
              <TreeItemLabel className="ly">{cardIcon}Night pass</TreeItemLabel>
            </TreeItem>
            <TreeItem value="weekend">
              <TreeItemLabel className="ly">{cardIcon}Full weekend</TreeItemLabel>
            </TreeItem>
          </TreeGroup>
        </TreeItem>
        <TreeItem value="type">
          <TreeItemLabel className="ly">{frameIcon}Type · Display</TreeItemLabel>
        </TreeItem>
        <TreeItem value="palette">
          <TreeItemLabel className="ly">{frameIcon}Palette</TreeItemLabel>
        </TreeItem>
      </Tree>
    </div>
  );
}

function Field(props: { axis: string; value: number; live: boolean }) {
  return (
    <div className={props.live ? "fd live" : "fd"}>
      <span className="ax">{props.axis}</span>
      <input aria-label={props.axis} id={"field-" + props.axis.toLowerCase()} inputMode="numeric" readOnly={true} value={String(props.value)} />
    </div>
  );
}

function Option(props: { label: string; on: boolean }) {
  return (
    <label className="tg">
      {props.label}
      <Switch className="switch" defaultChecked={props.on}>
        <SwitchThumb className="switch-thumb" />
      </Switch>
    </label>
  );
}

function Inspector(props: { width: number; height: number; radius: number; live: boolean }) {
  return (
    <div className="pn panel" style={{ right: "16px", top: "66px", width: "184px", paddingBottom: "13px" }}>
      <div className="ph">
        <span>Frame</span>
        <b id="frame-state">{props.live ? "Live resize" : "3 cards"}</b>
      </div>
      <div className="fld">
        <Field axis="X" value={282} live={false} />
        <Field axis="Y" value={506} live={false} />
        <Field axis="W" value={props.width} live={props.live} />
        <Field axis="H" value={props.height} live={props.live} />
      </div>
      <div className="ph" style={{ paddingTop: "14px" }}>
        <span>Radius</span>
        <b id="radius">{String(props.radius)}</b>
      </div>
      <div className="sl" role="slider" aria-label="Radius" aria-valuemin={0} aria-valuemax={38} aria-valuenow={props.radius} tabIndex={0}>
        <div className="sl-control">
          <div className="sl-track">
            <div className="sl-fill" style={{ width: String((props.radius / 38) * 100) + "%" }} />
            <div className="sl-thumb" style={{ left: String((props.radius / 38) * 100) + "%" }} />
          </div>
        </div>
      </div>
      <div className="ph" style={{ paddingTop: "16px" }}>
        <span>Fill</span>
        <b>Mixed</b>
      </div>
      <div className="sw">
        <i className="on" style={{ background: "#141414" }} />
        <i className="on" style={{ background: "#efe9dc" }} />
        <i className="on" style={{ background: "#d99a2b" }} />
        <i style={{ background: "#c9c2b0" }} />
        <i style={{ background: "#8c8a84" }} />
      </div>
      <div className="ph" style={{ paddingTop: "16px" }}>
        <span>Align</span>
        <b>Snap on</b>
      </div>
      <ToggleGroup className="al" aria-label="Align" multiple={true} defaultValue={["right", "bottom"]}>
        <Toggle className="al-item" value="left" aria-label="Align left">
          <Icon size={14}>
            <path d="M2.5 2v12M5.5 5h7M5.5 10h4" />
          </Icon>
        </Toggle>
        <Toggle className="al-item" value="center" aria-label="Align centre">
          <Icon size={14}>
            <path d="M8 2v12M4 5h8M5.5 10h5" />
          </Icon>
        </Toggle>
        <Toggle className="al-item" value="right" aria-label="Align right">
          <Icon size={14}>
            <path d="M13.5 2v12M3.5 5h7M6.5 10h4" />
          </Icon>
        </Toggle>
        <Toggle className="al-item" value="bottom" aria-label="Align bottom">
          <Icon size={14}>
            <path d="M2 13.5h12M5 3.5v7M10 6.5v4" />
          </Icon>
        </Toggle>
      </ToggleGroup>
      <div className="ph" style={{ paddingTop: "16px" }}>
        <span>Options</span>
      </div>
      <Option label="Keep ratio" on={false} />
      <Option label="Scale contents" on={true} />
      <Option label="Soft shadow" on={true} />
    </div>
  );
}

function Tools() {
  const [tool, setTool] = useState("move");
  const tools = [
    { name: "move", label: "Move", path: <path d="M3 2.5l9.5 5-4 1.3-1.7 4.2z" /> },
    { name: "frame", label: "Frame", path: <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" /> },
    { name: "ellipse", label: "Ellipse", path: <circle cx="8" cy="8" r="5.5" /> },
    { name: "pen", label: "Pen", path: <path d="M3 13l2-5 6-6 3 3-6 6z" /> },
    { name: "text", label: "Text", path: <path d="M3.5 4h9M8 4v9" /> },
    { name: "image", label: "Image", path: <path d="M2.5 11.5l3.5-4 3 3 2-2 2.5 3M2.5 2.5h11v11h-11z" /> },
  ];
  return (
    <Toolbar className="tb panel" aria-label="Tools">
      {tools.map((item) => (
        <ToolbarButton
          key={item.name}
          className="tool"
          aria-label={item.label}
          data-on={tool === item.name ? "" : undefined}
          onClick={(): void => setTool(item.name)}
        >
          <Icon size={16}>{item.path}</Icon>
        </ToolbarButton>
      ))}
      <ToolbarSeparator className="tb-sep" />
      <ToolbarButton className="tool" aria-label="Add">
        <Icon size={16}>
          <path d="M8 2.5v11M2.5 8h11" />
        </Icon>
      </ToolbarButton>
      <ToolbarButton className="tool" aria-label="Snap">
        <Icon size={16}>
          <circle cx="8" cy="8" r="2" />
          <path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2" />
        </Icon>
      </ToolbarButton>
      <ToolbarSeparator className="tb-sep" />
      <span className="tb-zoom">82%</span>
    </Toolbar>
  );
}

function App() {
  const [mode, setMode] = useState("canvas");
  const [width, setWidth] = useState(320);
  const [height, setHeight] = useState(214);
  const [radius, setRadius] = useState(13);
  const [live, setLive] = useState(false);

  useEffect(() => {
    const stage = new Stage({
      size: (w: number, h: number, r: number): void => {
        setWidth(w);
        setHeight(h);
        setRadius(r);
      },
      live: (on: boolean): void => {
        setLive(on);
      },
    });
    return () => {
      stage.dispose();
    };
  }, []);

  return (
    <div className="app">
      <Canvas />
      <div className="top">
        <div className="title">
          Verso<span>Summer campaign</span>
        </div>
        <SegmentedControl
          className="modes panel"
          aria-label="Workspace"
          value={mode}
          onValueChange={(value: string | null): void => {
            if (value !== null) setMode(value);
          }}
        >
          <SegmentedControlItem className="mode" value="design">Design</SegmentedControlItem>
          <SegmentedControlItem className="mode" value="canvas">Canvas</SegmentedControlItem>
          <SegmentedControlItem className="mode" value="motion">Motion</SegmentedControlItem>
        </SegmentedControl>
        <div className="people">
          <Avatar className="person" style={{ background: "#1f1f1f" }}>
            <AvatarFallback>I</AvatarFallback>
          </Avatar>
          <Avatar className="person" style={{ background: "#77756f" }}>
            <AvatarFallback>K</AvatarFallback>
          </Avatar>
          <Avatar className="person" style={{ background: "#b9b7b1", color: "#161616" }}>
            <AvatarFallback>M</AvatarFallback>
          </Avatar>
        </div>
        <Button className="share">Share</Button>
      </div>
      <Layers />
      <Inspector width={width} height={height} radius={radius} live={live} />
      <Tools />
    </div>
  );
}

const root = document.getElementById("root");
if (root !== null) createRoot(root).render(<App />);
