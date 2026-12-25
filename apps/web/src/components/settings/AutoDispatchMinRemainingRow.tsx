import {
  DEFAULT_AUTO_DISPATCH_MIN_REMAINING_PERCENT,
  MAX_AUTO_DISPATCH_MIN_REMAINING_PERCENT,
} from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { useState } from "react";

import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const WHOLE_PERCENT: Intl.NumberFormatOptions = { maximumFractionDigits: 0, useGrouping: false };

/** How much of a model's usage limit must be left for a group to give it a new task. */
export function AutoDispatchMinRemainingRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["autoDispatchMinRemainingPercent"]);
  const saved = mixed ? null : settings.autoDispatchMinRemainingPercent;
  // The draft holds the steps of a held stepper button, which commits once on release.
  const [field, setField] = useState({ saved, draft: saved });
  if (field.saved !== saved) setField({ saved, draft: saved });
  const revert = () => setField((current) => ({ ...current, draft: current.saved }));
  const row = setting("auto-dispatch-min-remaining");

  return (
    <SettingsRow
      serverScoped
      settingKeys={["autoDispatchMinRemainingPercent"]}
      {...row}
      description={gt`New tasks skip a model that has less than this much of its usage limit left and go to the next model in the group. At 0%, a model is skipped only after its limit runs out.`}
      resetAction={
        mixed ||
        settings.autoDispatchMinRemainingPercent !== DEFAULT_AUTO_DISPATCH_MIN_REMAINING_PERCENT ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ title: row.title }} to default`}
            onClick={() =>
              updateSettings({
                autoDispatchMinRemainingPercent: DEFAULT_AUTO_DISPATCH_MIN_REMAINING_PERCENT,
              })
            }
          />
        ) : null
      }
      control={
        <NumberField
          value={field.draft}
          min={0}
          max={MAX_AUTO_DISPATCH_MIN_REMAINING_PERCENT}
          step={1}
          smallStep={1}
          format={WHOLE_PERCENT}
          size="sm"
          className="w-auto"
          onValueChange={(draft) => setField((current) => ({ ...current, draft }))}
          onValueCommitted={(value) => {
            if (value === null) {
              revert();
              return;
            }
            // `saved` is null while targets differ, so an edit there reaches all of them.
            if (value === saved) return;
            updateSettings({ autoDispatchMinRemainingPercent: value }, { onFailed: revert });
          }}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label={gt`Decrease ${{ label: row.title }}`} />
            <NumberFieldInput
              aria-label={gt`${{ label: row.title }} in percent`}
              size={3}
              className="w-auto grow-0 text-right"
              placeholder={mixed ? gt`Mixed` : undefined}
              onKeyDown={commitNumberFieldOnEnter}
            />
            <span aria-hidden="true" className="self-center pr-2 text-xs">
              %
            </span>
            <NumberFieldIncrement aria-label={gt`Increase ${{ label: row.title }}`} />
          </NumberFieldGroup>
        </NumberField>
      }
    />
  );
}
