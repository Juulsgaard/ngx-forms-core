import {
  assertInInjectionContext,
  computed,
  DestroyRef,
  effect,
  EffectRef,
  inject,
  Injector,
  isSignal,
  signal,
  Signal,
  untracked
} from "@angular/core";
import {IFormPage} from "./form-page.interface";
import {FormLayerControls} from "../units/controls";
import {IFormRoot} from "../units/root/form-root.interface";
import {Subscribable, Unsubscribable} from "rxjs";
import {FormPageAction, FormPageOptions, FormPageUpdateOptions, WarningDialog} from "./form-page.types";
import {FormConfirmService} from "./form-confirm.service";
import {formRoot} from "../units/root/form-root.ctor";
import {toSignal} from "@angular/core/rxjs-interop";
import {DeepPartial, isFunction, parseError} from "@juulsgaard/ts-tools";
import {willAlterForm} from "../tools/form-population";
import {IRequestState, requestState} from "@juulsgaard/signal-tools";


export class FormPage<T> implements IFormPage<T> {

  readonly controls: Signal<FormLayerControls<T>>;
  readonly form: IFormRoot<T>;
  readonly value: Signal<T>;

  private readonly submitRequest = signal<IRequestState|undefined>(undefined);
  readonly submitting: Signal<boolean>;
  readonly submitError: Signal<Error | undefined>;

  private readonly deleteRequest = signal<IRequestState|undefined>(undefined);
  readonly deleting: Signal<boolean>;
  readonly deleteError: Signal<Error | undefined>;

  readonly hasSubmit: boolean;
  readonly showSubmit: Signal<boolean>;
  readonly canSubmit: Signal<boolean>;

  readonly hasDelete: boolean;
  readonly showDelete: Signal<boolean>;

  //<editor-fold desc="Options">
  private readonly onSubmit?: FormPageAction<T>;
  public readonly submitBtnText: string;
  private readonly submitWarning?: (value: T) => WarningDialog;

  private readonly onDelete?: FormPageAction<T>;
  public readonly deleteBtnText: string;
  private readonly deleteWarning?: (value: T) => WarningDialog;

  private readonly warningService?: FormConfirmService;
  private readonly injector?: Injector;

  private requireInjector(): Injector | undefined {
    if (this.injector) return this.injector;
    assertInInjectionContext(FormPage);
    return undefined;
  }

  //</editor-fold>

  constructor(
    type: "create" | "update",
    controls: FormLayerControls<T>,
    options: FormPageOptions<T>
  ) {

    this.form = formRoot
      .build(controls)
      .withErrors(...options.errorValidators)
      .withWarnings(...options.warningValidators)
      .done();

    this.controls = this.form.controls;
    this.value = this.form.value;

    this.warningService = options.warningService;

    this.onSubmit = options.onSubmit;
    this.submitBtnText = options.submitBtnText;
    this.submitWarning = options.submitWarning;

    this.onDelete = options.onDelete;
    this.deleteBtnText = options.deleteBtnText;
    this.deleteWarning = options.deleteWarning;

    this.hasSubmit = !!this.onSubmit;
    this.canSubmit = computed(() => {
      if (!this.hasSubmit) return false;
      return type === 'update' ? this.form.canUpdate() : this.form.canCreate();
    });
    this.showSubmit = !this.hasSubmit ? signal(false) :
      options.canSubmit == null ? signal(true) :
        isSignal(options.canSubmit) ? options.canSubmit :
          toSignal(options.canSubmit, {injector: this.requireInjector(), initialValue: false});

    this.hasDelete = !!options.onDelete;
    this.showDelete = !this.hasDelete ? signal(false) :
      options.canDelete == null ? signal(true) :
        isSignal(options.canDelete) ? options.canDelete :
          toSignal(options.canDelete, {injector: this.requireInjector(), initialValue: false});

    this.submitting = computed(() => this.submitRequest()?.loading() ?? false);
    this.submitError = computed(() => this.submitRequest()?.error());

    this.deleting = computed(() => this.deleteRequest()?.loading() ?? false);
    this.deleteError = computed(() => this.deleteRequest()?.error());

    // If needed, get warning rendering service
    if (this.submitWarning || this.deleteWarning) {
      if (!this.warningService) {
        this.warningService = this.requireInjector()?.get(FormConfirmService) ?? inject(FormConfirmService);
      }
    }
  }

  //<editor-fold desc="Update">
  update(value: DeepPartial<T> | T | undefined) {
    const changed = willAlterForm(this.form, value);
    if (!changed) return;
    this.form.reset(value);
  }

  /** Update the form from a signal */
  updateFrom(
    values: Signal<DeepPartial<T>|undefined> | Signal<T|undefined>,
    options?: FormPageUpdateOptions
  ): EffectRef;
  /** Update the form from a computation (tracked) */
  updateFrom(
    values: (() => DeepPartial<T>|undefined) | (() => T|undefined),
    options?: FormPageUpdateOptions
  ): EffectRef;
  /** Update the form from a subscribable */
  updateFrom(
    values: Subscribable<DeepPartial<T>|undefined> | Subscribable<T|undefined>,
    options?: FormPageUpdateOptions
  ): Unsubscribable;
  updateFrom(
    values: (() => DeepPartial<T>|undefined) | (() => T|undefined) | Subscribable<DeepPartial<T>|undefined> | Subscribable<T|undefined>,
    options?: FormPageUpdateOptions
  ): EffectRef | Unsubscribable {

    if (isFunction(values)) {
      if (!options?.injector) assertInInjectionContext(this.updateFrom);

      return effect(
        () => this.update(values()),
        {injector: options?.injector, manualCleanup: options?.manualCleanup}
      );
    }

    if (options?.manualCleanup && !options?.injector) assertInInjectionContext(this.updateFrom);

    const sub = values.subscribe({next: v => this.update(v)});

    if (options?.manualCleanup) {
      const destroy = options.injector?.get(DestroyRef) ?? inject(DestroyRef);
      destroy.onDestroy(() => sub.unsubscribe());
    }

    return sub;
  }
  //</editor-fold>

  //<editor-fold desc="Submit">
  submit(): IRequestState {
    if (!this.showSubmit()) return requestState(false);
    if (!this.canSubmit()) return requestState(false);
    if (this.submitting()) return requestState(false);

    if (!this.form.isValid()) return requestState(false);

    return requestState(this.submitAsync());
  }

  private async submitAsync() {

    const value = this.form.getValidValue();

    const shouldSubmit = await this.shouldSubmit(value);
    if (!shouldSubmit) return;

    const submit = this.onSubmit!;
    const state = execute(() => submit(value));
    this.submitRequest.set(state);

    await state;
  }

  private async shouldSubmit(value: T) {
    if (!this.submitWarning) return true;

    if (!this.warningService) {
      console.error('Could not render submission warning');
      throw Error('Could not render submission warning');
    }

    const warning = this.submitWarning(value)
    return await this.warningService.confirmSubmit(warning);
  }
  //</editor-fold>

  //<editor-fold desc="Delete">
  delete(): IRequestState {
    if (!this.showDelete()) return requestState(false);
    if (this.deleting()) return requestState(false);

    return requestState(this.deleteAsync());
  }

  private async deleteAsync() {
    const value = untracked(this.form.value);

    const shouldDelete = await this.shouldDelete(value);
    if (!shouldDelete) return;

    const doDelete = this.onDelete!;
    const state = execute(() => doDelete(value));
    this.deleteRequest.set(state);

    await state;
  }

  private async shouldDelete(value: T) {
    if (!this.deleteWarning) return true;

    if (!this.warningService) {
      console.error('Could not render deletion warning');
      throw Error('Could not render deletion warning');
    }

    const warning = this.deleteWarning(value);
    return await this.warningService.confirmDelete(warning);
  }
  //</editor-fold>
}

function execute(action: () => Promise<any> | Subscribable<any> | void): IRequestState {
  try {
    const result = action();
    if (result instanceof IRequestState) return result;
    return requestState(result);
  } catch (e: unknown) {
    return requestState.error(parseError(e));
  }
}
