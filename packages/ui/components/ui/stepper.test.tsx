import { StrictMode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it } from "vitest"
import { Stepper, StepperIndicator, StepperItem, StepperTrigger } from "./stepper"

it("updates indicators even when the steps and active value are unchanged", () => {
  const steps = (
    <StepperItem step={1}>
      <StepperIndicator>Fallback</StepperIndicator>
    </StepperItem>
  )
  const { rerender } = render(<Stepper indicators={{ active: "First" }}>{steps}</Stepper>)
  expect(screen.getByText("First")).toBeInTheDocument()
  rerender(<Stepper indicators={{ active: "Second" }}>{steps}</Stepper>)
  expect(screen.getByText("Second")).toBeInTheDocument()
})

it("keeps keyboard focus on mounted steps after a trigger is removed", () => {
  const stepper = (steps: number[]) => (
    <StrictMode>
      <Stepper>
        {steps.map((step) => (
          <StepperItem key={step} step={step}>
            <StepperTrigger>Step {step}</StepperTrigger>
          </StepperItem>
        ))}
      </Stepper>
    </StrictMode>
  )
  const { rerender } = render(stepper([1, 2, 3]))
  const first = screen.getByRole("tab", { name: "Step 1" })
  const last = screen.getByRole("tab", { name: "Step 3" })
  first.focus()
  fireEvent.keyDown(first, { key: "ArrowRight" })
  expect(screen.getByRole("tab", { name: "Step 2" })).toHaveFocus()
  rerender(stepper([1, 3]))
  first.focus()
  fireEvent.keyDown(first, { key: "ArrowRight" })
  expect(last).toHaveFocus()
  fireEvent.keyDown(last, { key: "ArrowLeft" })
  expect(first).toHaveFocus()
  fireEvent.keyDown(first, { key: "End" })
  expect(last).toHaveFocus()
  fireEvent.keyDown(last, { key: "Home" })
  expect(first).toHaveFocus()
  rerender(stepper([1, 2, 3]))
  fireEvent.keyDown(first, { key: "ArrowRight" })
  expect(screen.getByRole("tab", { name: "Step 2" })).toHaveFocus()
})
